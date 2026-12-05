import type { JSX } from 'react';

/**
 * Application shell (F0 bootstrap).
 *
 * F0 delivers the same-origin skeleton only: the board, login and card
 * views arrive with F1/F2. The shell exists so the build pipeline,
 * asset handling and same-origin serving are proven end to end.
 */
export function App(): JSX.Element {
  return (
    <main className="app-shell">
      <h1>AI Command Center</h1>
      <p>Bootstrap shell — board and account views land with F1/F2.</p>
    </main>
  );
}