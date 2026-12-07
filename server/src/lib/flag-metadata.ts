/** Neutral inventory: no database, environment reads, or runtime startup. */
import inventory from './flag-metadata.json' with { type: 'json' };
export type FlagMode = 'off' | 'log' | 'on';
export const FLAG_MODES: readonly FlagMode[] = ['off', 'log', 'on'];
export const FLAG_METADATA = inventory;
export const PRODUCT_FLAG_NAMES = inventory.productFlags.map(row => row.feature);
export const STOP_GATE_NAMES = inventory.stopGateKinds.map(row => row.feature);
export const REGISTERED_FLAG_NAMES = [...PRODUCT_FLAG_NAMES, 'boot'];
export const ACTIVATION_FLAG_NAMES = [...REGISTERED_FLAG_NAMES, ...STOP_GATE_NAMES];
export const flagEnvironmentName = (name: string) => `SWARM_FLAG_${name.toUpperCase()}`;
