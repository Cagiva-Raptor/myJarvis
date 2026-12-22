/** Text helpers shared between the message renderer and voice output. */

/** Remove <think> reasoning blocks so they are neither shown nor spoken. */
export function stripThinkTags(text: string): string {
  let cleaned = text.replace(/<think>[\s\S]*?<\/think>\s*/gi, '');
  cleaned = cleaned.replace(/^[\s\S]*?<\/think>\s*/i, '');
  return cleaned.trim();
}

/**
 * Splits a (possibly still streaming) reply into its reasoning and its answer.
 * Handles a closed <think> block, a block whose opening tag was cut off, and a
 * block that is still open while the model is thinking.
 */
export function splitReasoning(text: string): { reasoning: string; answer: string; thinking: boolean } {
  let reasoning = '';
  let rest = text.replace(/<think>([\s\S]*?)<\/think>\s*/gi, (_, inner: string) => {
    reasoning += `${inner.trim()}\n\n`;
    return '';
  });
  const close = rest.search(/<\/think>/i);
  if (close >= 0) {
    reasoning += rest.slice(0, close);
    rest = rest.slice(close).replace(/^<\/think>\s*/i, '');
  }
  let thinking = false;
  const open = rest.search(/<think>/i);
  if (open >= 0) {
    reasoning += rest.slice(open + '<think>'.length);
    rest = rest.slice(0, open);
    thinking = true;
  }
  return { reasoning: reasoning.trim(), answer: rest.trim(), thinking };
}
