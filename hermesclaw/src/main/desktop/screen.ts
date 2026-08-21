import { desktopCapturer, screen } from 'electron';
import * as fs from 'fs';
import * as path from 'path';

export interface Screenshot {
  imageBase64: string;
  filePath: string;
  width: number;
  height: number;
}

export async function captureScreenshot(screenshotDir: string): Promise<Screenshot> {
  const display = screen.getPrimaryDisplay();
  const scale = display.scaleFactor || 1;
  const targetW = Math.min(Math.round(display.size.width * scale), 1600);
  const targetH = Math.max(1, Math.round((targetW * display.size.height) / Math.max(display.size.width, 1)));

  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: targetW, height: targetH },
  });
  if (!sources.length) throw new Error('No screen source available');
  const thumb = sources[0].thumbnail;
  if (thumb.isEmpty()) throw new Error('Screenshot capture returned an empty image');

  const png = thumb.toPNG();
  await fs.promises.mkdir(screenshotDir, { recursive: true });
  const filePath = path.join(screenshotDir, `shot_${Date.now()}.png`);
  await fs.promises.writeFile(filePath, png);
  const size = thumb.getSize();
  return { imageBase64: png.toString('base64'), filePath, width: size.width, height: size.height };
}
