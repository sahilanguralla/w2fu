import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import BrandIcon, { resolveBrandIconPalette } from './BrandIcon';

test('resolveBrandIconPalette returns exact spec colors for light, dark, and classic', () => {
  assert.deepEqual(resolveBrandIconPalette('light'), {
    bgStart: '#0f766e',
    bgEnd: '#115e59',
    fg: '#ffffff',
    accent: '#5eead4',
    slash: '#e11d48',
  });
  assert.deepEqual(resolveBrandIconPalette('dark'), {
    bgStart: '#2dd4bf',
    bgEnd: '#14b8a6',
    fg: '#0b1120',
    accent: '#f0fdfa',
    slash: '#e11d48',
  });
  assert.deepEqual(resolveBrandIconPalette('classic'), {
    bgStart: '#1976d2',
    bgEnd: '#1565c0',
    fg: '#ffffff',
    accent: '#80cbc4',
    slash: '#d32f2f',
  });
  assert.deepEqual(resolveBrandIconPalette('unknown'), resolveBrandIconPalette('light'));
  assert.deepEqual(resolveBrandIconPalette(undefined), resolveBrandIconPalette('light'));
});

test('BrandIcon renders F4 vector SVG with unique defs IDs per instance across themes', () => {
  const html = renderToStaticMarkup(
    React.createElement(
      React.Fragment,
      null,
      React.createElement(BrandIcon, { size: 34, theme: 'light' }),
      React.createElement(BrandIcon, { size: 40, theme: 'dark' }),
      React.createElement(BrandIcon, { size: 48, theme: 'classic', decorative: false }),
    ),
  );
  assert.ok(html.includes('viewBox="0 0 64 64"'));
  assert.ok(html.includes('aria-hidden="true"'));
  assert.ok(html.includes('role="img"'));
  assert.ok(html.includes('aria-label="w2fu"'));
  assert.ok(html.includes('width="34"'));
  assert.ok(html.includes('width="40"'));
  assert.ok(html.includes('width="48"'));
  assert.ok(html.includes('#0f766e'));
  assert.ok(html.includes('#2dd4bf'));
  assert.ok(html.includes('#0b1120'));
  assert.ok(html.includes('#f0fdfa'));
  assert.ok(html.includes('#1976d2'));
  assert.ok(html.includes('#d32f2f'));

  const gradIds = [...html.matchAll(/<linearGradient[^>]*\sid="([^"]+)"/g)].map((m) => m[1]);
  const clipIds = [...html.matchAll(/<clipPath[^>]*\sid="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(gradIds.length, 3);
  assert.equal(new Set(gradIds).size, 3, 'Each BrandIcon instance must have a unique gradient ID');
  assert.equal(clipIds.length, 3);
  assert.equal(new Set(clipIds).size, 3, 'Each BrandIcon instance must have a unique clipPath ID');
  for (const id of gradIds) {
    assert.ok(html.includes(`url(#${id})`), `Expected fill="url(#${id})"`);
  }
  for (const id of clipIds) {
    assert.ok(html.includes(`url(#${id})`), `Expected clip-path="url(#${id})"`);
  }
});
