import studioHtml from './samples/studio.html?raw';
import { t } from './copy';
import type { Result } from './types';

export function replay(): Result {
  return {
    artifact: {
      title: t('sampleTitle'),
      plan: [t('samplePlanTask'), t('samplePlanStore')],
      summary: t('sampleSummary'),
      html: studioHtml,
      limitations: [t('sampleLimitation')],
    },
    metrics: { model: '', elapsedMs: 0, checks: 3 },
  };
}
