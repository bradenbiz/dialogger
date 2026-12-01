/** Public YouTube watch, shorts, live, embed, and youtu.be links. Used by the server and the import form. */
const YT_URL_RE =
  /^https?:\/\/(?:www\.|m\.|music\.)?(?:youtube\.com\/(?:watch\?|shorts\/|live\/|embed\/)|youtu\.be\/)/i;

export function isValidYouTubeUrl(url: string): boolean {
  return YT_URL_RE.test(url.trim());
}
