// A time into a run, as the playback readout writes it. The run's length picks the form, so the
// elapsed time and the total read alike: `mm:ss` under an hour, `hh:mm` from an hour, and days
// before the hours past a day.

const two = (n: number): string => String(n).padStart(2, '0')

export function clockText(ms: number, wallMs: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (wallMs < 3_600_000) return `${two(Math.floor(s / 60))}:${two(s % 60)}`
  const minutes = Math.floor(s / 60)
  const clock = `${two(Math.floor(minutes / 60) % 24)}:${two(minutes % 60)}`
  return wallMs < 86_400_000 ? clock : `${String(Math.floor(minutes / 1440))}d ${clock}`
}
