import { Given } from '@cucumber/cucumber';
import assert from 'node:assert/strict';
import type { ApplicationWorld } from './application';

Given('the mock embeddings for {string} match {string} at {int}% for {int} search(es)', async function(
  this: ApplicationWorld,
  workspaceName: string,
  title: string,
  percent: number,
  searches: number,
) {
  assert(this.currentWindow && this.mockOpenAIServer);
  // The mock endpoint consumes vectors in order. Include the starter wiki's notes
  // in the same order as the indexer, without assuming a particular template.
  const titles = await this.currentWindow.evaluate(async name => {
    const workspace = (await window.service.workspace.getWorkspacesAsList()).find(item => item.name === name);
    if (!workspace) throw new Error(`Missing workspace: ${name}`);
    const notes = await window.service.wikiEmbedding.getWikiNotes(workspace.id);
    return notes.filter(note => typeof note.text === 'string' && note.text.trim()).map(note => note.title);
  }, workspaceName);
  assert(titles.includes(title), `Missing note to index: ${title}`);

  // sqlite-vec uses L2 distance and the desktop reports max(0, 1 - distance).
  // Keep the query identical across threshold changes; only the target is near it.
  const vector = (coordinate: number) => ({ embedding: [coordinate, ...new Array<number>(383).fill(0)] });
  this.mockOpenAIServer.addRules([
    ...titles.map(item => vector(item === title ? 1 : -1)),
    ...Array.from({ length: searches }, () => vector(percent / 100)),
  ]);
});
