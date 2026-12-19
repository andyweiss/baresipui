/**
 * @file lane.c Per-port lanes: channel selection and plain-RTP transmit
 *
 * A context mixes all SIP callers of one account into a stereo frame.  Each
 * lane (one talktome bridge port) takes channel 1, channel 2 or both from
 * that frame and sends them to its own talktome producer.  Receive sources
 * bound to a lane play on the lane's output channels (see rtp.c), so the
 * two halves of a stereo SIP call can serve two talktome users at once
 * while every lane shares the account's single mixer clock.
 */

#include <errno.h>
#include <math.h>
#include <string.h>

#include "mediasoup_bridge.h"


#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif


static void record_error_locked(struct ms_context *ctx, const char *reason,
				int err)
{
	str_ncpy(ctx->last_error, reason, sizeof(ctx->last_error));
	ctx->last_errno = err;
	++ctx->error_generation;
}


static bool valid_channel_pair(uint8_t left, uint8_t right)
{
	if (!left && !right)
		return true;
	if (left < 1 || left > MS_CHANNELS || right < 1 ||
	    right > MS_CHANNELS)
		return false;

	/* talktome: left == right is mono, otherwise right == left + 1. */
	return left == right || right == left + 1;
}


static void lane_destructor(void *arg)
{
	struct ms_lane *lane = arg;

	list_unlink(&lane->le);
	lane->tx_rtp = mem_deref(lane->tx_rtp);
	lane->tx_mbuf = mem_deref(lane->tx_mbuf);
	lane->preroll_buf = mem_deref(lane->preroll_buf);
	if (lane->encoder) {
		opus_encoder_destroy(lane->encoder);
		lane->encoder = NULL;
	}
}


static int lane_encoder_create(OpusEncoder **encp, int channels,
			       int bitrate_bps)
{
	OpusEncoder *enc;
	int opus_err;

	enc = opus_encoder_create(MS_SRATE, channels, OPUS_APPLICATION_VOIP,
				  &opus_err);
	if (!enc) {
		warning("mediasoup_bridge: opus encoder: %s\n",
			opus_strerror(opus_err));
		return opus_err == OPUS_ALLOC_FAIL ? ENOMEM : EPROTO;
	}

	opus_err  = opus_encoder_ctl(enc, OPUS_SET_BITRATE(bitrate_bps));
	opus_err |= opus_encoder_ctl(enc, OPUS_SET_VBR(1));
	opus_err |= opus_encoder_ctl(enc, OPUS_SET_SIGNAL(OPUS_SIGNAL_VOICE));
	opus_err |= opus_encoder_ctl(enc, OPUS_SET_DTX(0));
	if (opus_err != OPUS_OK) {
		warning("mediasoup_bridge: opus encoder setup: %s\n",
			opus_strerror(opus_err));
		opus_encoder_destroy(enc);
		return EPROTO;
	}

	*encp = enc;
	return 0;
}


static int lane_channels(uint8_t in_left, uint8_t in_right)
{
	return in_left && in_left != in_right ? 2 : 1;
}


struct ms_lane *ms_lane_find(struct ms_context *ctx, const char *lane_id)
{
	struct le *le;

	if (!ctx || !lane_id)
		return NULL;

	for (le = ctx->lanes.head; le; le = le->next) {
		struct ms_lane *lane = le->data;

		if (!str_cmp(lane->id, lane_id))
			return lane;
	}

	return NULL;
}


int ms_lane_open(struct ms_context *ctx, const char *lane_id,
		 uint8_t in_left, uint8_t in_right, uint8_t out_left,
		 uint8_t out_right, int bitrate_bps, bool *created,
		 bool *changed)
{
	struct ms_lane *lane;
	OpusEncoder *encoder = NULL;
	OpusEncoder *old_encoder = NULL;
	int channels;
	int err;

	if (!ctx || !ms_valid_identifier(lane_id, MS_LANE_SIZE) ||
	    !valid_channel_pair(in_left, in_right) ||
	    !valid_channel_pair(out_left, out_right))
		return EINVAL;
	if (bitrate_bps <= 0)
		bitrate_bps = ctx->bitrate_bps;
	if (bitrate_bps < MS_BITRATE_MIN || bitrate_bps > MS_BITRATE_MAX)
		return EINVAL;

	channels = lane_channels(in_left, in_right);

	/* Encoder setup can allocate; do it before taking the lock. */
	err = lane_encoder_create(&encoder, channels, bitrate_bps);
	if (err)
		return err;

	mtx_lock(ctx->mutex);
	if (ctx->closing) {
		mtx_unlock(ctx->mutex);
		opus_encoder_destroy(encoder);
		return ESHUTDOWN;
	}

	lane = ms_lane_find(ctx, lane_id);
	if (lane) {
		const bool same = lane->in_left == in_left &&
				  lane->in_right == in_right &&
				  lane->out_left == out_left &&
				  lane->out_right == out_right &&
				  lane->bitrate_bps == bitrate_bps;

		if (created)
			*created = false;
		if (changed)
			*changed = !same;
		if (same) {
			mtx_unlock(ctx->mutex);
			opus_encoder_destroy(encoder);
			return 0;
		}

		old_encoder = lane->encoder;
		lane->encoder = encoder;
		if (lane->enc_channels != channels && lane->preroll_buf)
			memset(lane->preroll_buf, 0, lane->preroll_frames *
			       MS_FRAME_SAMPC * sizeof(*lane->preroll_buf));
		lane->enc_channels = channels;
		lane->bitrate_bps = bitrate_bps;
		lane->in_left = in_left;
		lane->in_right = in_right;
		lane->out_left = out_left;
		lane->out_right = out_right;
		mtx_unlock(ctx->mutex);
		opus_encoder_destroy(old_encoder);
		return 0;
	}

	if (list_count(&ctx->lanes) >= MS_MAX_LANES) {
		mtx_unlock(ctx->mutex);
		opus_encoder_destroy(encoder);
		return ENOSPC;
	}

	lane = mem_zalloc(sizeof(*lane), lane_destructor);
	if (!lane) {
		mtx_unlock(ctx->mutex);
		opus_encoder_destroy(encoder);
		return ENOMEM;
	}

	lane->tx_mbuf = mbuf_alloc(RTP_HEADER_SIZE + MS_OPUS_MAX_PACKET);
	if (!lane->tx_mbuf) {
		mtx_unlock(ctx->mutex);
		opus_encoder_destroy(encoder);
		mem_deref(lane);
		return ENOMEM;
	}

	lane->ctx = ctx;
	str_ncpy(lane->id, lane_id, sizeof(lane->id));
	lane->encoder = encoder;
	lane->enc_channels = channels;
	lane->bitrate_bps = bitrate_bps;
	lane->in_left = in_left;
	lane->in_right = in_right;
	lane->out_left = out_left;
	lane->out_right = out_right;
	lane->tx_muted = true;
	lane->tx_gain_permille = MS_GAIN_UNITY;
	lane->tx_level_dbfs = MS_DBFS_FLOOR;
	lane->tx_peak_dbfs = MS_DBFS_FLOOR;
	lane->vad_level_dbfs = MS_DBFS_FLOOR;
	list_append(&ctx->lanes, &lane->le, lane);
	mtx_unlock(ctx->mutex);

	if (created)
		*created = true;
	if (changed)
		*changed = true;
	return 0;
}


int ms_lane_close(struct ms_context *ctx, const char *lane_id, bool *changed)
{
	struct ms_lane *lane;

	if (!ctx || !ms_valid_identifier(lane_id, MS_LANE_SIZE))
		return EINVAL;

	mtx_lock(ctx->mutex);
	lane = ms_lane_find(ctx, lane_id);
	if (lane) {
		lane->closing = true;
		lane->tx_ready = false;
		list_unlink(&lane->le);
	}
	mtx_unlock(ctx->mutex);

	/* Receive sockets of the lane are released with their sources. */
	(void)ms_sources_remove_lane(ctx, lane_id);
	mem_deref(lane);

	if (changed)
		*changed = lane != NULL;
	return 0;
}


static double peak_dbfs(const int16_t *sampv, size_t sampc)
{
	int peak = 0;
	size_t i;

	for (i = 0; i < sampc; ++i) {
		const int v = sampv[i] < 0 ? -(int)sampv[i] : sampv[i];

		if (v > peak)
			peak = v;
	}

	return peak ? 20.0 * log10((double)peak / 32768.0) : MS_DBFS_FLOOR;
}


static int lane_send_rtp_locked(struct ms_lane *lane, const uint8_t *payload,
				size_t payload_len)
{
	struct rtp_header hdr = {
		.ver  = RTP_VERSION,
		.m    = false,
		.pt   = lane->tx_pt,
		.seq  = ++lane->tx_seq,
		.ts   = lane->tx_timestamp,
		.ssrc = lane->tx_ssrc,
	};
	int err;

	mbuf_reset(lane->tx_mbuf);
	err  = rtp_hdr_encode(lane->tx_mbuf, &hdr);
	err |= mbuf_write_mem(lane->tx_mbuf, payload, payload_len);
	if (err)
		return err;

	lane->tx_mbuf->pos = 0;
	err = udp_send(rtp_sock(lane->tx_rtp), &lane->tx_remote,
		       lane->tx_mbuf);
	if (err)
		return err;

	++lane->tx_packets;
	lane->tx_bytes += lane->tx_mbuf->end;
	lane->tx_timestamp += MS_FRAME_SAMP_PER_CH;
	return 0;
}


/* Picks the lane's channels out of the interleaved stereo account frame. */
static size_t lane_extract(const struct ms_lane *lane, const int16_t *sampv,
			   int16_t *out)
{
	size_t i;

	if (lane->enc_channels == 2) {
		memcpy(out, sampv, MS_FRAME_SAMPC * sizeof(*out));
		return MS_FRAME_SAMPC;
	}

	for (i = 0; i < MS_FRAME_SAMP_PER_CH; ++i)
		out[i] = sampv[i * MS_CHANNELS + (lane->in_left - 1)];

	return MS_FRAME_SAMP_PER_CH;
}


static void lane_tone(struct ms_lane *lane, int16_t *out, size_t sampc)
{
	const size_t frames = sampc / (size_t)lane->enc_channels;
	const uint32_t period = MS_SRATE;
	size_t i;
	int ch;

	for (i = 0; i < frames; ++i) {
		const double phase = 2.0 * M_PI * (double)lane->tone_hz *
				     (double)lane->tone_sample / (double)period;
		const int16_t v = (int16_t)(MS_TONE_AMPLITUDE * sin(phase));

		for (ch = 0; ch < lane->enc_channels; ++ch)
			out[i * (size_t)lane->enc_channels + (size_t)ch] = v;
		lane->tone_sample = (lane->tone_sample + 1) % period;
	}
}


static void lane_process_locked(struct ms_context *ctx, struct ms_lane *lane,
				const int16_t *sampv, uint64_t now)
{
	int16_t pcm[MS_FRAME_SAMPC];
	uint8_t packet[MS_OPUS_MAX_PACKET];
	size_t sampc;
	int encoded;
	int err;

	if (lane->closing || !lane->in_left)
		return;

	sampc = lane_extract(lane, sampv, pcm);
	if (lane->tone_hz)
		lane_tone(lane, pcm, sampc);
	else
		ms_apply_gain(pcm, sampc, lane->tx_gain_permille);

	/* Meters and VAD see the processed signal, before the PTT mute. */
	lane->tx_level_dbfs = ms_level_dbfs(pcm, sampc);
	lane->tx_peak_dbfs = peak_dbfs(pcm, sampc);
	lane->tx_last_frame_ms = now;
	if (lane->tx_level_dbfs > lane->vad_level_dbfs)
		lane->vad_level_dbfs = lane->tx_level_dbfs;

	if (lane->preroll_frames && lane->preroll_buf) {
		int16_t *slot = &lane->preroll_buf[lane->preroll_head *
						   MS_FRAME_SAMPC];
		int16_t delayed[MS_FRAME_SAMPC];

		/* Swap: the oldest frame goes out, the current one waits. */
		memcpy(delayed, slot, sampc * sizeof(*slot));
		memcpy(slot, pcm, sampc * sizeof(*slot));
		memcpy(pcm, delayed, sampc * sizeof(*pcm));
		lane->preroll_head = (lane->preroll_head + 1) %
				     lane->preroll_frames;
	}

	if (!lane->tx_ready || !lane->tx_rtp)
		return;

	/* A muted producer keeps sending silence so RTP timing stays intact. */
	if (lane->tx_muted)
		memset(pcm, 0, sampc * sizeof(*pcm));

	encoded = opus_encode(lane->encoder, pcm, MS_FRAME_SAMP_PER_CH,
			      packet, sizeof(packet));
	if (encoded < 0) {
		++lane->tx_errors;
		record_error_locked(ctx, "opus-encode-failed", EPROTO);
		return;
	}

	err = lane_send_rtp_locked(lane, packet, (size_t)encoded);
	if (err) {
		++lane->tx_errors;
		record_error_locked(ctx, "rtp-send-failed", err);
	}
}


void ms_lanes_process(struct ms_context *ctx, const int16_t *sampv,
		      size_t sampc)
{
	const uint64_t now = tmr_jiffies();
	struct le *le;

	if (!ctx || !sampv || sampc != MS_FRAME_SAMPC)
		return;

	mtx_lock(ctx->mutex);
	if (ctx->closing) {
		mtx_unlock(ctx->mutex);
		return;
	}

	ctx->tx_last_frame_ms = now;
	for (le = ctx->lanes.head; le; le = le->next)
		lane_process_locked(ctx, le->data, sampv, now);
	mtx_unlock(ctx->mutex);
}


static void tx_ignore_recv(const struct sa *src, const struct rtp_header *hdr,
			   struct mbuf *mb, void *arg)
{
	(void)src;
	(void)hdr;
	(void)mb;
	(void)arg;
}


/* Returns a referenced lane, or NULL when absent or closing. */
static struct ms_lane *lane_get(struct ms_context *ctx, const char *lane_id,
				int *errp)
{
	struct ms_lane *lane;

	mtx_lock(ctx->mutex);
	if (ctx->closing) {
		mtx_unlock(ctx->mutex);
		*errp = ESHUTDOWN;
		return NULL;
	}
	lane = ms_lane_find(ctx, lane_id);
	if (lane && !lane->closing)
		mem_ref(lane);
	else
		lane = NULL;
	mtx_unlock(ctx->mutex);

	*errp = lane ? 0 : ENOENT;
	return lane;
}


int ms_tx_configure(struct ms_context *ctx, const char *lane_id,
		    const struct sa *remote, uint8_t pt, uint32_t ssrc,
		    bool *changed, uint16_t *local_port)
{
	struct ms_lane *lane;
	struct rtp_sock *candidate = NULL;
	struct rtp_sock *retired = NULL;
	struct rtp_sock *rtp = NULL;
	uint16_t candidate_port = 0;
	uint64_t generation;
	bool shutdown;
	bool same;
	bool allocated = false;
	int err;

	if (!ctx || !remote || pt > 127 || !ssrc)
		return EINVAL;
	if (sa_af(remote) != sa_af(&ms_bind_addr))
		return EAFNOSUPPORT;

	lane = lane_get(ctx, lane_id, &err);
	if (!lane)
		return err;

	mtx_lock(ctx->mutex);
	if (lane->tx_rtp)
		rtp = mem_ref(lane->tx_rtp);
	mtx_unlock(ctx->mutex);

	if (!rtp) {
		err = ms_rtp_socket_alloc_ephemeral(&candidate, &candidate_port,
						    tx_ignore_recv, lane);
		if (err) {
			mtx_lock(ctx->mutex);
			record_error_locked(ctx, "tx-socket-allocate-failed",
					    err);
			mtx_unlock(ctx->mutex);
			goto out;
		}

		mtx_lock(ctx->mutex);
		if (ctx->closing || lane->closing) {
			mtx_unlock(ctx->mutex);
			mem_deref(candidate);
			err = ESHUTDOWN;
			goto out;
		}
		if (!lane->tx_rtp) {
			lane->tx_rtp = candidate;
			candidate = NULL;
			lane->tx_local_port = candidate_port;
			++lane->tx_socket_generation;
			allocated = true;
		}
		rtp = mem_ref(lane->tx_rtp);
		mtx_unlock(ctx->mutex);
		mem_deref(candidate);
	}

	mtx_lock(ctx->mutex);
	generation = lane->tx_socket_generation;
	mtx_unlock(ctx->mutex);

	/* The retained socket keeps the probe sends alive without the lock. */
	err = ms_send_probe(rtp, remote, 3);
	if (err) {
		mtx_lock(ctx->mutex);
		if (allocated && lane->tx_rtp == rtp &&
		    lane->tx_socket_generation == generation &&
		    !lane->tx_ready) {
			retired = lane->tx_rtp;
			lane->tx_rtp = NULL;
			lane->tx_local_port = 0;
			++lane->tx_socket_generation;
		}
		record_error_locked(ctx, "tx-probe-failed", err);
		mtx_unlock(ctx->mutex);
		mem_deref(retired);
		goto out;
	}

	mtx_lock(ctx->mutex);
	if (ctx->closing || lane->closing || lane->tx_rtp != rtp ||
	    lane->tx_socket_generation != generation) {
		shutdown = ctx->closing || lane->closing;
		mtx_unlock(ctx->mutex);
		err = shutdown ? ESHUTDOWN : EAGAIN;
		goto out;
	}

	same = lane->tx_ready && lane->tx_pt == pt && lane->tx_ssrc == ssrc &&
	       sa_cmp(&lane->tx_remote, remote, SA_ALL);
	if (!same) {
		lane->tx_remote = *remote;
		lane->tx_pt = pt;
		lane->tx_ssrc = ssrc;
		lane->tx_seq = rand_u16();
		lane->tx_timestamp = rand_u32();
		lane->tx_ready = true;
	}
	if (local_port)
		*local_port = lane->tx_local_port;
	mtx_unlock(ctx->mutex);

	if (changed)
		*changed = !same;
	err = 0;

out:
	mem_deref(rtp);
	mem_deref(lane);
	return err;
}


int ms_tx_set_mute(struct ms_context *ctx, const char *lane_id, bool mute,
		   bool *changed)
{
	struct ms_lane *lane;
	int err;

	if (!ctx)
		return EINVAL;

	lane = lane_get(ctx, lane_id, &err);
	if (!lane)
		return err;

	mtx_lock(ctx->mutex);
	if (changed)
		*changed = lane->tx_muted != mute;
	lane->tx_muted = mute;
	mtx_unlock(ctx->mutex);

	mem_deref(lane);
	return 0;
}


int ms_tx_set_gain(struct ms_context *ctx, const char *lane_id,
		   uint32_t permille, bool *changed)
{
	struct ms_lane *lane;
	int err;

	if (!ctx || permille > MS_GAIN_MAX)
		return EINVAL;

	lane = lane_get(ctx, lane_id, &err);
	if (!lane)
		return err;

	mtx_lock(ctx->mutex);
	if (changed)
		*changed = lane->tx_gain_permille != permille;
	lane->tx_gain_permille = permille;
	mtx_unlock(ctx->mutex);

	mem_deref(lane);
	return 0;
}


int ms_tx_set_tone(struct ms_context *ctx, const char *lane_id, uint32_t hz,
		   bool *changed)
{
	struct ms_lane *lane;
	int err;

	if (!ctx || (hz != 0 && hz != 400 && hz != 1000))
		return EINVAL;

	lane = lane_get(ctx, lane_id, &err);
	if (!lane)
		return err;

	mtx_lock(ctx->mutex);
	if (changed)
		*changed = lane->tone_hz != hz;
	if (lane->tone_hz != hz)
		lane->tone_sample = 0;
	lane->tone_hz = hz;
	mtx_unlock(ctx->mutex);

	mem_deref(lane);
	return 0;
}


/*
 * Audio-level trigger in the module: the telemetry timer checks every lane
 * each MS_VAD_MS and reports a crossing of the threshold at once, so the
 * control plane can open talk within a frame or two of speech starting.
 */
int ms_lane_set_vad(struct ms_context *ctx, const char *lane_id, bool enable,
		    double threshold_dbfs)
{
	struct ms_lane *lane;
	int err;

	if (!ctx || threshold_dbfs < MS_DBFS_FLOOR || threshold_dbfs > 0.0)
		return EINVAL;

	lane = lane_get(ctx, lane_id, &err);
	if (!lane)
		return err;

	mtx_lock(ctx->mutex);
	lane->vad_enabled = enable;
	lane->vad_threshold_dbfs = threshold_dbfs;
	lane->vad_active_sent = false;
	lane->vad_level_dbfs = MS_DBFS_FLOOR;
	mtx_unlock(ctx->mutex);

	mem_deref(lane);
	return 0;
}


/* Pre-roll in ms, rounded down to whole 20 ms frames; 0 turns it off. */
int ms_lane_set_preroll(struct ms_context *ctx, const char *lane_id,
			uint32_t ms, bool *changed)
{
	const size_t frames = ms / MS_PTIME;
	struct ms_lane *lane;
	int16_t *buf = NULL;
	int16_t *old = NULL;
	int err;

	if (!ctx || frames > MS_PREROLL_MAX_FRAMES)
		return EINVAL;

	if (frames) {
		buf = mem_zalloc(frames * MS_FRAME_SAMPC * sizeof(*buf), NULL);
		if (!buf)
			return ENOMEM;
	}

	lane = lane_get(ctx, lane_id, &err);
	if (!lane) {
		mem_deref(buf);
		return err;
	}

	mtx_lock(ctx->mutex);
	if (changed)
		*changed = lane->preroll_frames != frames;
	if (lane->preroll_frames != frames) {
		old = lane->preroll_buf;
		lane->preroll_buf = buf;
		buf = NULL;
		lane->preroll_frames = frames;
		lane->preroll_head = 0;
	}
	mtx_unlock(ctx->mutex);

	mem_deref(old);
	mem_deref(buf);
	mem_deref(lane);
	return 0;
}
