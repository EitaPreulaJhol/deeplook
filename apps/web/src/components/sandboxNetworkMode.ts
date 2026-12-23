import type { SandboxNetworkMode } from '../api/types';

/** Chave do nome de cada modo de rede no dicionario do sandbox. */
export const NETWORK_MODE_LABEL = {
  isolated: 'netModeIsolated',
  fake: 'netModeFake',
  internet: 'netModeInternet',
} as const satisfies Record<SandboxNetworkMode, string>;

/** A chave da explicacao de cada modo. */
export const NETWORK_MODE_HELP = {
  isolated: 'netModeIsolatedHelp',
  fake: 'netModeFakeHelp',
  internet: 'netModeInternetHelp',
} as const satisfies Record<SandboxNetworkMode, string>;
