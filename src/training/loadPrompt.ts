import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const trainingDir = path.dirname(fileURLToPath(import.meta.url));

/** Read a training file from this folder, or from src/training when the app runs from dist/. */
export function loadTrainingText(fileName: string): string {
  const besideModule = path.join(trainingDir, fileName);
  const inSourceTree = path.join(process.cwd(), 'src', 'training', fileName);
  const target = fs.existsSync(besideModule) ? besideModule : inSourceTree;
  return fs.readFileSync(target, 'utf8').trim();
}

export function loadIntentPrompt(): string {
  return loadTrainingText('intent-prompt.md');
}

export function loadAssistantPrompt(): string {
  return loadTrainingText('assistant-prompt.md');
}
