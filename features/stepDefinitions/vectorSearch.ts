import { Given, Then } from '@cucumber/cucumber';
import assert from 'node:assert/strict';
import { lastWikiSearch, wikiWorkspaceId } from '../supports/mockWiki';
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
  const titles = await this.currentWindow.evaluate(async workspaceId => {
    const notes = await window.service.wikiEmbedding.getWikiNotes(workspaceId);
    return notes.filter(note => typeof note.text === 'string' && note.text.trim()).map(note => note.title);
  }, await wikiWorkspaceId(this, workspaceName));
  assert(titles.includes(title), `Missing note to index: ${title}`);

  // sqlite-vec uses L2 distance and the desktop reports max(0, 1 - distance).
  // Keep the query identical across threshold changes; only the target is near it.
  const vector = (coordinate: number) => ({ embedding: [coordinate, ...new Array<number>(383).fill(0)] });
  this.mockOpenAIServer.addRules([
    ...titles.map(item => vector(item === title ? 1 : -1)),
    ...Array.from({ length: searches }, () => vector(percent / 100)),
  ]);
});

Then('the last Wiki vector result should include {string} at {int}%', async function(this: ApplicationWorld, title: string, percent: number) {
  const { items } = lastWikiSearch(this.mockOpenAIServer?.getLastRequest() ?? null, await wikiWorkspaceId(this, 'wiki'), 'vector');
  const hit = items.find(item => item.title === title);
  assert(typeof hit?.similarity === 'number', `Missing similarity for ${title}`);
  assert.equal((hit.similarity * 100).toFixed(1), percent.toFixed(1));
});

Then('the last Wiki vector result should be empty at threshold {float}', async function(this: ApplicationWorld, threshold: number) {
  const result = lastWikiSearch(this.mockOpenAIServer?.getLastRequest() ?? null, await wikiWorkspaceId(this, 'wiki'), 'vector');
  assert.equal(result.threshold, threshold);
  assert.deepEqual(result.items, []);
});
