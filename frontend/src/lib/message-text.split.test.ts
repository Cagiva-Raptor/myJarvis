import { it, expect } from 'vitest';
import { splitReasoning } from './message-text';

it('splits a closed think block from the answer', () => {
  expect(splitReasoning('<think>plan</think>\nHallo')).toEqual({ reasoning: 'plan', answer: 'Hallo', thinking: false });
});

it('marks an open think block as still thinking', () => {
  expect(splitReasoning('<think>nog bezig')).toEqual({ reasoning: 'nog bezig', answer: '', thinking: true });
});

it('handles a block whose opening tag is missing', () => {
  expect(splitReasoning('denk</think>Antwoord')).toEqual({ reasoning: 'denk', answer: 'Antwoord', thinking: false });
});

it('returns plain text unchanged', () => {
  expect(splitReasoning('gewoon')).toEqual({ reasoning: '', answer: 'gewoon', thinking: false });
});
