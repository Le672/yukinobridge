/** Invoke immediately: form preventDefault() must run before the event returns. */
export function guard(task, onError) {
  return (...args) => {
    try { void Promise.resolve(task(...args)).catch(onError); }
    catch (error) { onError(error); }
  };
}
