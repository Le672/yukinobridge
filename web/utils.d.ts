export function guard<Args extends unknown[]>(task: (...args: Args) => unknown, onError: (error: unknown) => void): (...args: Args) => void;
