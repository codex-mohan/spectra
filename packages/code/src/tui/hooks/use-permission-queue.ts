import { useRef, useState, useCallback } from 'react';
import type { SecurityManager } from '../../security/index.js';
import type { PermissionRequest } from '../../security/types.js';

export function usePermissionQueue(securityRef: React.MutableRefObject<SecurityManager | null>) {
	const owners = useRef(new Map<string, SecurityManager>());
	const permissionQueueRef = useRef<PermissionRequest[]>([]);
	const [permissionRequest, setPermissionRequest] = useState<PermissionRequest | null>(null);

	const showNextPermission = useCallback(() => {
		const next = permissionQueueRef.current[0] ?? null;
		setPermissionRequest(next);
	}, []);

	const enqueuePermission = useCallback(
		(req: PermissionRequest, manager?: SecurityManager) => {
			if (manager) owners.current.set(req.id, manager);
			permissionQueueRef.current.push(req);
			if (!permissionRequest) {
				showNextPermission();
			}
		},
		[permissionRequest, showNextPermission],
	);

	const resolvePermission = useCallback(
		(id: string, response: { action: 'once' | 'always' | 'deny' }) => {
			(owners.current.get(id) ?? securityRef.current)?.respondToRequest(id, response);
			owners.current.delete(id);
			permissionQueueRef.current = permissionQueueRef.current.filter((r) => r.id !== id);
			showNextPermission();
		},
		[showNextPermission],
	);

	return {
		permissionRequest,
		enqueuePermission,
		resolvePermission,
	};
}
