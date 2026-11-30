// CallGrid recording links (api.callgrid.com/api/recordings/...) need the API key, so a browser can't
// open them directly. Route them through /api/recording, which adds the key server-side.
// TrackDrive and other recording links are returned unchanged.
export const isCallGridRecording = (url: string | null | undefined) =>
  /^https:\/\/api\.callgrid\.com\//.test(String(url || ''))

export function playableRecordingUrl(url: string | null | undefined): string {
  if (!url) return ''
  return isCallGridRecording(url) ? `/api/recording?url=${encodeURIComponent(url)}` : url
}
