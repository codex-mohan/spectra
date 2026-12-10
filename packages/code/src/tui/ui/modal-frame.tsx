import type { ReactNode } from 'react';
import { c } from '../theme.js';

export interface ModalFrameLayout {
	width: number;
	height: number;
	innerWidth: number;
}

export interface ModalFrameProps {
	termWidth: number;
	termHeight: number;
	width: number;
	height: number;
	top?: 'center' | 'upper';
	title?: ReactNode;
	titleColor?: string;
	rightHint?: ReactNode;
	footer?: ReactNode;
	footerJustify?: 'center' | 'space-between';
	children: ReactNode | ((layout: ModalFrameLayout) => ReactNode);
}

export function ModalFrame({
	termWidth,
	termHeight,
	width,
	height,
	top = 'center',
	title,
	titleColor = c.accent,
	rightHint = 'esc',
	footer,
	footerJustify = 'center',
	children,
}: ModalFrameProps) {
	// Callers size against the content area. The shell grows by the border so
	// existing innerWidth/height arithmetic stays valid.
	const requestedWidth = Math.max(8, Math.min(width, termWidth - 6));
	const requestedHeight = Math.max(6, Math.min(height, termHeight - 5));
	const modalWidth = requestedWidth + 2;
	const modalHeight = requestedHeight + 3;
	const modalLeft = Math.max(0, Math.floor((termWidth - modalWidth) / 2));
	const modalTop =
		top === 'upper'
			? Math.max(0, Math.floor((termHeight - modalHeight) / 3))
			: Math.max(1, Math.floor((termHeight - modalHeight) / 2));
	const layout = { width: requestedWidth, height: requestedHeight, innerWidth: requestedWidth - 4 };
	const body = typeof children === 'function' ? children(layout) : children;

	return (
		<box position="absolute" left={0} right={0} top={0} bottom={0} backgroundColor={c.bgOverlay}>
			<box
				position="absolute"
				left={modalLeft}
				top={modalTop}
				width={modalWidth}
				height={modalHeight}
				backgroundColor={c.bgCard}
				border
				borderStyle="rounded"
				borderColor={c.border}
				flexDirection="column"
				overflow="hidden"
			>
				{title !== undefined && (
					<>
						<box
							height={2}
							paddingX={2}
							paddingTop={1}
							flexDirection="row"
							justifyContent="space-between"
							flexShrink={0}
						>
							<text fg={titleColor} attributes={1} height={1}>
								{title}
							</text>
							{rightHint !== undefined && (
								<text fg={c.dim} height={1}>
									{rightHint}
								</text>
							)}
						</box>
						<box height={1} paddingX={2} flexShrink={0}>
							<text fg={c.border}>{'─'.repeat(Math.max(0, layout.innerWidth))}</text>
						</box>
					</>
				)}
				{body}
				<box flexGrow={1} />
				{footer !== undefined && (
					<box paddingX={2} paddingTop={1} flexDirection="row" justifyContent={footerJustify} flexShrink={0}>
						{footer}
					</box>
				)}
				<box height={1} flexShrink={0} />
			</box>
		</box>
	);
}
