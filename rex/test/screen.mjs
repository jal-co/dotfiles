import { createTestApp, widthOf } from 'tui';
import { LinearApp } from '../src/linear-tui.mjs';

// The command center's screen for a given state, as full-width lines of text, the way tests read it.
export function renderScreen(state, columns, rows) {
  const app = Object.assign(Object.create(LinearApp.prototype), { state: { selected: {}, ...state }, dirty: false, draw() {}, remember() {} });
  const screen = createTestApp({ columns, rows, surfaces: false, view: (frame) => app.drawScreen(frame) });
  return screen.screen().map((line) => line + ' '.repeat(Math.max(0, columns - widthOf(line))));
}
