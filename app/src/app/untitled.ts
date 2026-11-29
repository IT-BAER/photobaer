// Photoshop's default document names: Untitled-1, Untitled-2, ... counted per session, one number per new
// untitled document. `peek` shows the name the next one gets; `take` uses it up.
let used = 0;
export const peekUntitled = (word: string) => `${word}-${used + 1}`;
export const takeUntitled = (word: string) => `${word}-${++used}`;
// `typed` when it is a name of its own, else the next Untitled-n (taken, also when typed is that very name).
export const docNameOr = (typed: string | undefined, word: string) => {
  const own = typed?.trim();
  return own && own !== peekUntitled(word) ? own : takeUntitled(word);
};
export const resetUntitled = () => { used = 0; };
