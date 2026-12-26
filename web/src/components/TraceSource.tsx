import { createContext, useContext } from 'react';

export const TraceSource = createContext<{ generation: string; reload: () => void }>({
  generation: '', reload() {},
});

export function ReadError({ message, retry }: { message: string; retry?: () => void }) {
  const { reload } = useContext(TraceSource);
  return (
    <div className="read-error" role="alert">
      <span>{message}</span>
      {retry && <button onClick={retry}>Retry</button>}
      <button onClick={reload}>Reload session</button>
    </div>
  );
}
