import { useStableTerminalDimensions } from '../hooks/use-stable-terminal-dimensions.js';
import { resolveImageRenderProtocol } from '@opentui/core';
import { ToolImages } from './tool-images.js';
import { memo, useEffect, useState, Fragment } from 'react';
import { useRenderer } from '@opentui/react';
import { c } from '../theme.js';
import { openLinkAtPointer } from '../utils/link-open.js';
import { MessageView } from './message.js';
import type { ChatMessage } from '../types.js';

function ChatAreaImpl({
	messages,
	showThinking = true,
	showToolCalls = true,
	revertPoint,
	onMessageClick,
	onTaskClick,
}: {
	messages: ChatMessage[];
	showThinking?: boolean;
	showToolCalls?: boolean;
	revertPoint?: string | null;
	onMessageClick?: (msg: ChatMessage) => void;
	onTaskClick?: (childSessionId: string) => void;
}) {
	const renderer = useRenderer();
	const { width, height } = useStableTerminalDimensions();
	const [capabilities, setCapabilities] = useState(renderer.capabilities);
	useEffect(() => {
		renderer.on('capabilities', setCapabilities);
		return () => { renderer.off('capabilities', setCapabilities); };
	}, [renderer]);
	const protocol = resolveImageRenderProtocol('auto', capabilities, !!renderer.resolution);
	const visible = messages.filter((msg) => {
		if (msg.role === 'tool' && !showToolCalls) return false;
		return true;
	});

	return (
		<box flexDirection="column">
			<scrollbox
				onMouseUp={(event) => openLinkAtPointer(renderer, event)}
				flexGrow={1}
				stickyScroll={true}
				stickyStart="bottom"
				scrollY={true}
				backgroundColor={c.bg}
				viewportCulling={true}
				focusable={false}
				paddingRight={2}
				verticalScrollbarOptions={{ trackOptions: { backgroundColor: c.sbTrack, foregroundColor: c.sbThumb } }}
			>
				<box height={1} />
				{visible.length === 0 ? (
					<box flexDirection="column" alignItems="center" justifyContent="center" flexGrow={1}>
						<text fg={c.dim}>No messages yet</text>
						<text fg={c.dim}>Type below to start chatting</text>
					</box>
				) : (
					visible.map((msg, i) => (
						<Fragment key={msg.id}>
							<MessageView
								width={width}
								msg={msg}
								showThinking={showThinking}
								isFirst={i === 0}
								isRevertPoint={msg.id === revertPoint}
								onMessageClick={onMessageClick}
								onTaskClick={onTaskClick}
							/>
							{msg.role === 'tool' && !!msg.images?.length && (
								<ToolImages images={msg.images} protocol={protocol} width={width} height={height} />
							)}
						</Fragment>
					))
				)}
			</scrollbox>
		</box>
	);
}

/** Memoized: draft typing and streaming updates must not reconcile the whole transcript. */
export const ChatArea = memo(ChatAreaImpl);
