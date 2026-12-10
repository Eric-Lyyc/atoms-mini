import { PreviewStage, PreviewValidationError, validateSource } from './previewRuntime';

self.addEventListener('message', (event: MessageEvent<string>) => {
  try {
    validateSource(event.data);
    self.postMessage({});
  } catch (error) {
    if (error instanceof PreviewValidationError) {
      self.postMessage({ stage: error.stage, message: error.message.slice(error.stage.length + 3) });
      return;
    }
    self.postMessage({ stage: PreviewStage.Html, message: 'The source could not be checked.' });
  }
});
