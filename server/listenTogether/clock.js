// Monotonic server clock matching backend/clock/clock.go
const epochWallMs = Date.now();
const epochMonoNs = process.hrtime.bigint();

export function nowMs() {
  const elapsedNs = process.hrtime.bigint() - epochMonoNs;
  return epochWallMs + Number(elapsedNs / 1_000_000n);
}
