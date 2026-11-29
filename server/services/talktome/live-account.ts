import { parseAccountsFile } from '../accounts-file';
import { syncLiveAccount } from '../account-runtime';
import { getBaresipConnection } from '../baresip-connection';
import { normalizeAccountUri } from '../talktome-bridge-config';

/**
 * Applies an account's new audio devices (mediasoup or the restored ones) to
 * the running baresip by re-creating its UA, so exposing an account needs no
 * baresip restart. Returns an error message instead of throwing: the saved
 * files are already consistent, only the live UA may lag behind.
 */
export async function applyLiveAccountAudio(
  accountsPath: string,
  accountUri: string,
): Promise<string | undefined> {
  try {
    const target = normalizeAccountUri(accountUri);
    const entry = (await parseAccountsFile(accountsPath)).find((candidate) => {
      try {
        return normalizeAccountUri(candidate.uri) === target;
      } catch {
        return false;
      }
    });
    if (!entry) return 'SIP account not found in the accounts file';
    const config = useRuntimeConfig();
    const connection = getBaresipConnection(
      config.baresipHost as string,
      parseInt(config.baresipPort as string, 10),
    );
    if (!connection.isConnected()) return 'baresip is not connected';
    await syncLiveAccount(connection, entry, entry.uri);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
