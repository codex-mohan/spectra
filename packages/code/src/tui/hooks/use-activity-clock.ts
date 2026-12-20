import { useEffect, useState } from 'react';

// Only mounted, active indicators subscribe. Never tick the app or transcript.
const listeners = new Set<(time: number) => void>();
let timer: ReturnType<typeof setInterval> | undefined;

export function useActivityClock(active: boolean) {
	const [now, setNow] = useState(() => performance.now());
	useEffect(() => {
		if (!active) return;
		listeners.add(setNow);
		timer ??= setInterval(() => {
			const time = performance.now();
			for (const notify of listeners) notify(time);
		}, 100);
		return () => {
			listeners.delete(setNow);
			if (!listeners.size) {
				clearInterval(timer);
				timer = undefined;
			}
		};
	}, [active]);
	return now;
}
