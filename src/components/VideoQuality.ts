export const videoQualityOptions = [
  { label: 'Original when possible', data: 'auto' },
  { label: 'Auto · adapt to connection', data: 'adaptive' },
  { label: '1080p · 8 Mbps', data: '1080p' },
  { label: '720p · 4 Mbps', data: '720p' },
  { label: '480p · 1.5 Mbps', data: '480p' },
];

export function videoDisplaySize(): [number, number] | null {
  const scale = window.devicePixelRatio || 1;
  const width = Math.round(window.screen.width * scale);
  const height = Math.round(window.screen.height * scale);
  return width > 0 && height > 0 ? [width, height] : null;
}
