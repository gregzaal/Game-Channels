/**
 * Fleet identities, for running more than one bot application on one database.
 *
 * There is one fleet today, `prod`. The column and these types stay because leases,
 * identify buckets, runtime flags and metrics are all keyed by fleet, so a second
 * identity can be added later without rebuilding those tables.
 */
/**
 * **Append only, never insert or reorder.** {@link fleetOrdinal} is the array
 * index and is packed into advisory-lock keys that are already live, so moving
 * an existing entry repoints a running fleet's locks at another fleet's
 * namespace.
 */
export const FLEETS = ['prod'] as const;

export type Fleet = (typeof FLEETS)[number];

/** The default for self-host and for any row written before fleets existed. */
export const DEFAULT_FLEET: Fleet = 'prod';

/**
 * Stable small integer per fleet, for packing into advisory-lock keys.
 *
 * Derived from the position in {@link FLEETS}, so **never reorder that array** —
 * a fleet's ordinal is baked into live lock keys, and changing it would let two
 * fleets collide on a lock that is meant to serialize exactly one of them.
 */
export function fleetOrdinal(fleet: Fleet): number {
  return FLEETS.indexOf(fleet);
}

/**
 * Namespaces an advisory-lock key by fleet.
 *
 * Advisory locks are scoped by database and by nothing else — the key is a bare
 * integer, so two fleets sharing a database would contend on the same lock
 * whatever tables they touch. That is correct for work on shared rows and wrong
 * for per-fleet work: one fleet must not block another from claiming a shard, and
 * Discord's `max_concurrency` is per application, so a shared identify throttler
 * would compute wrong spacing for both.
 *
 * Uses the single 64-bit `pg_advisory_*(bigint)` form rather than the two-int
 * form, because the two-int form's second slot is already spent on the identify
 * bucket. Layout: `<base:32><fleet:16><slot:16>`.
 *
 * @param base  the lock's own namespace (e.g. `IDENTIFY_ADVISORY_LOCK`)
 * @param fleet which fleet is asking
 * @param slot  the sub-key within that namespace (e.g. an identify bucket)
 */
export function fleetAdvisoryKey(base: number, fleet: Fleet, slot = 0): bigint {
  if (!Number.isInteger(slot) || slot < 0 || slot > 0xffff) {
    throw new RangeError(`advisory slot out of range: ${slot}`);
  }
  return (BigInt(base) << 32n) | (BigInt(fleetOrdinal(fleet)) << 16n) | BigInt(slot);
}
