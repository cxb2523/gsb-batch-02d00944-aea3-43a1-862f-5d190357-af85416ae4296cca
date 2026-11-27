import { DecoderViewport, type ViewportState } from '../../src/engine/renderer';
import { espressoMachineProject } from '../../src/projects/espressoMachine';

const container = document.getElementById('stage')!;
const viewport = new DecoderViewport(container, espressoMachineProject, {});

// Start paused so every transition below goes through the on-demand requestRender() path.
viewport.updateState({ playing: false } as Partial<ViewportState>);

// Expose internals for the Playwright assertions. These stay inside the throwaway harness page.
(window as unknown as Record<string, unknown>).viewport = viewport;
void import('three').then((three) => {
  (window as unknown as Record<string, unknown>).THREE = three;
});
