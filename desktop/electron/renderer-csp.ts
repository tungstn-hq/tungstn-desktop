export const rendererCsp = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: tungstn-media-cache: tungstn-media-download: tungstn-media-playback:",
  "media-src 'self' data: blob: mxc: tungstn-media-download: tungstn-media-playback:",
  "connect-src 'self' mxc:",
  "frame-src 'self' https://www.youtube-nocookie.com/embed/ https://player.vimeo.com/video/ https://open.spotify.com/embed/ https://w.soundcloud.com/player/",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join("; ");
