// The complete browser runtime: Beam's core plus React islands. React itself
// remains lazy: importing Beam on a page without island markers does not
// download React. Pages without islands can import '@benqoder/beam/core'.
import './islands';
export * from './core';
