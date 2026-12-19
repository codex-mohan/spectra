import { memo, useMemo, useState } from 'react';
import { c } from '../theme.js';
import { previewSize } from '../live-tool-streaming.js';
import type { ChatMessage } from '../types.js';

interface ToolImageProps {
	images: NonNullable<ChatMessage['images']>;
	protocol: 'kitty' | 'sixel' | 'blocks';
	width: number;
	height: number;
}

const MAX_PREVIEW_BYTES = 16 * 1024 * 1024;

function Preview({ image, protocol, width, height, initial }: Omit<ToolImageProps, 'images'> & {
	image: ToolImageProps['images'][number];
	initial: boolean;
}) {
	const [open, setOpen] = useState(initial);
	const [failed, setFailed] = useState(false);
	const [dimensions, setDimensions] = useState('');
	const bytes = Buffer.byteLength(image.data, 'base64');
	const supported = protocol !== 'blocks' && !failed && bytes > 0 && bytes <= MAX_PREVIEW_BYTES;
	const source = useMemo(() => supported && open ? Buffer.from(image.data, 'base64') : undefined,
		[image.data, supported, open]);
	const size = previewSize(width, height);
	return (
		<box paddingLeft={3} flexDirection="column">
			<box height={1} onMouseDown={supported ? () => setOpen(value => !value) : undefined}>
				<text fg={c.dim} wrapMode="none" truncate>
					{image.mimeType} · {Math.ceil(bytes / 1024)} KB{dimensions}
					{supported ? open ? ' · collapse' : ' · expand' : failed ? ' · preview unavailable' : ''}
				</text>
			</box>
			{source && <image source={source} protocol={protocol} fit="fit" width={size.width} height={size.height}
				onLoad={loaded => setDimensions(' · ' + loaded.width + '×' + loaded.height)}
				onError={() => setFailed(true)} />}
		</box>
	);
}

export const ToolImages = memo(function ToolImages({ images, ...props }: ToolImageProps) {
	return <>{images.map((image, index) =>
		<Preview key={index} image={image} initial={index === 0} {...props} />
	)}</>;
});
