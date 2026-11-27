import { useEffect, useState } from 'react';
import { c } from '../theme.js';
import { ModalFrame } from './modal-frame.js';

type KeyHandler = (key: unknown) => void;

function keyName(value: unknown): string | undefined {
	return value !== null && typeof value === 'object' && 'name' in value && typeof value.name === 'string' ? value.name : undefined;
}

export interface OnboardingMenuItem {
	id: string;
	label: string;
	desc?: string;
	hint?: string;
}

function OnboardingMenuDialog(props: {
	title: string;
	subtitle?: string;
	items: OnboardingMenuItem[];
	initialIndex?: number;
	footer: string;
	onSelect: (id: string) => void;
	onCancel: () => void;
	registerHandler: (fn: KeyHandler | null) => void;
	termWidth: number;
	termHeight: number;
}) {
	const { title, subtitle, items, initialIndex = 0, footer, onSelect, onCancel, registerHandler, termWidth, termHeight } = props;
	const [sel, setSel] = useState(Math.min(initialIndex, Math.max(0, items.length - 1)));

	useEffect(() => {
		registerHandler((key) => {
			const name = keyName(key);
			if (name === 'up') {
				setSel((value) => (value > 0 ? value - 1 : items.length - 1));
				return;
			}
			if (name === 'down') {
				setSel((value) => (value < items.length - 1 ? value + 1 : 0));
				return;
			}
			if (name === 'return' || name === 'enter') {
				const item = items[sel];
				if (item) onSelect(item.id);
				return;
			}
			if (name === 'escape') onCancel();
		});
		return () => registerHandler(null);
	}, [items, sel, onSelect, onCancel, registerHandler]);

	const height = Math.min(20, Math.max(8, termHeight - 4));
	return (
		<ModalFrame
			termWidth={termWidth}
			termHeight={termHeight}
			width={68}
			height={height}
			title={title}
			footer={<text fg={c.dim}>{footer}</text>}
		>
			<box flexDirection="column" paddingX={2} paddingTop={1} gap={0}>
				{subtitle ? <text fg={c.subtext}>{subtitle}</text> : null}
				<box height={1} />
				{items.map((item, index) => {
					const active = index === sel;
					return (
						<box key={item.id} flexDirection="column" marginTop={item.desc ? 1 : 0}>
							<box
								flexDirection="row"
								gap={1}
								paddingLeft={1}
								paddingRight={1}
								backgroundColor={active ? c.bgSelect : c.bgCard}
							>
								<text fg={active ? c.accent : c.dim}>{active ? '●' : ' '}</text>
								<text fg={active ? c.text : c.subtext} attributes={active ? 1 : 0}>{item.label}</text>
								{item.hint ? <text fg={c.dim}>{item.hint}</text> : null}
							</box>
							{item.desc ? <text fg={c.dim} paddingLeft={3}>{item.desc}</text> : null}
						</box>
					);
				})}
			</box>
		</ModalFrame>
	);
}

export function OnboardingWelcomeDialog(props: {
	envProvider?: { id: string; label: string };
	savedModel?: string | null;
	onConnect: () => void;
	onUseEnv: (providerId: string) => void;
	onKeepCurrent: () => void;
	onSkip: () => void;
	registerHandler: (fn: KeyHandler | null) => void;
	termWidth: number;
	termHeight: number;
}) {
	const items: OnboardingMenuItem[] = [];
	if (props.envProvider) {
		items.push({
			id: 'env',
			label: `Use ${props.envProvider.label} from the environment`,
			hint: 'recommended',
		});
	}
	if (props.savedModel) {
		items.push({ id: 'keep', label: `Keep current model`, hint: props.savedModel });
	}
	items.push({ id: 'connect', label: 'Connect a provider…' });
	items.push({ id: 'skip', label: 'Skip for now' });

	return (
		<OnboardingMenuDialog
			title="Setup 1/5 · Welcome"
			subtitle="Connect a model provider so you can start. This takes about a minute."
			items={items}
			footer="↑↓ select · enter choose · esc skip"
			onSelect={(id) => {
				if (id === 'env' && props.envProvider) props.onUseEnv(props.envProvider.id);
				else if (id === 'keep') props.onKeepCurrent();
				else if (id === 'connect') props.onConnect();
				else props.onSkip();
			}}
			onCancel={props.onSkip}
			registerHandler={props.registerHandler}
			termWidth={props.termWidth}
			termHeight={props.termHeight}
		/>
	);
}

export function OnboardingApprovalsDialog(props: {
	current: 'always-ask' | 'write' | 'yolo';
	onSave: (mode: 'always-ask' | 'write' | 'yolo') => void;
	onBack: () => void;
	registerHandler: (fn: KeyHandler | null) => void;
	termWidth: number;
	termHeight: number;
}) {
	const items: OnboardingMenuItem[] = [
		{ id: 'write', label: 'Write files automatically', hint: 'recommended', desc: 'Shell commands still ask before running.' },
		{ id: 'always-ask', label: 'Ask before every write', desc: 'Every file write and command requires approval.' },
		{ id: 'yolo', label: 'YOLO — no prompts', desc: 'No approval prompts. Use only in trusted directories.' },
	];
	const initialIndex = Math.max(0, items.findIndex((item) => item.id === props.current));
	return (
		<OnboardingMenuDialog
			title="Setup 4/5 · Approvals"
			subtitle="How should Spectra handle tool actions?"
			items={items}
			initialIndex={initialIndex}
			footer="↑↓ select · enter save · esc back"
			onSelect={(id) => props.onSave(id as 'always-ask' | 'write' | 'yolo')}
			onCancel={props.onBack}
			registerHandler={props.registerHandler}
			termWidth={props.termWidth}
			termHeight={props.termHeight}
		/>
	);
}

export function OnboardingSymbolsDialog(props: {
	current: 'unicode' | 'nerd';
	onSave: (mode: 'unicode' | 'nerd') => void;
	onBack: () => void;
	registerHandler: (fn: KeyHandler | null) => void;
	termWidth: number;
	termHeight: number;
}) {
	const items: OnboardingMenuItem[] = [
		{ id: 'unicode', label: 'Unicode (safe everywhere)', desc: '⚙   ◇   →   ⊕   ✓   ⠋' },
		{ id: 'nerd', label: 'Nerd Font', desc: '\u{f0493}   \u{f0219}   \u{f061f}   \u{f0b4a}   \u{f012c}   ⠋' },
	];
	const initialIndex = props.current === 'nerd' ? 1 : 0;
	return (
		<OnboardingMenuDialog
			title="Setup 5/5 · Terminal symbols"
			subtitle="If a sample shows a box or blank, choose Unicode."
			items={items}
			initialIndex={initialIndex}
			footer="↑↓ select · enter save · esc back"
			onSelect={(id) => props.onSave(id as 'unicode' | 'nerd')}
			onCancel={props.onBack}
			registerHandler={props.registerHandler}
			termWidth={props.termWidth}
			termHeight={props.termHeight}
		/>
	);
}

export function OnboardingDoneDialog(props: {
	provider: string;
	model: string;
	approvals: string;
	glyphs: string;
	onFinish: () => void;
	registerHandler: (fn: KeyHandler | null) => void;
	termWidth: number;
	termHeight: number;
}) {
	useEffect(() => {
		props.registerHandler((key) => {
			const name = keyName(key);
			if (name === 'return' || name === 'enter' || name === 'escape') props.onFinish();
		});
		return () => props.registerHandler(null);
	}, [props]);

	return (
		<ModalFrame
			termWidth={props.termWidth}
			termHeight={props.termHeight}
			width={64}
			height={14}
			title="Setup complete"
			rightHint=""
			footer={<text fg={c.dim}>enter start · esc close</text>}
		>
			<box flexDirection="column" paddingX={2} paddingTop={1} gap={0}>
				<text fg={c.success}>You're ready.</text>
				<box height={1} />
				<box flexDirection="row" gap={2}><text fg={c.dim}>Provider</text><text fg={c.text}>{props.provider || '—'}</text></box>
				<box flexDirection="row" gap={2}><text fg={c.dim}>Model   </text><text fg={c.text}>{props.model || '—'}</text></box>
				<box flexDirection="row" gap={2}><text fg={c.dim}>Approvals</text><text fg={c.text}>{props.approvals}</text></box>
				<box flexDirection="row" gap={2}><text fg={c.dim}>Symbols </text><text fg={c.text}>{props.glyphs}</text></box>
				<box height={1} />
				<text fg={c.dim}>Try “explain this repository”, /help, or /onboarding to revisit.</text>
			</box>
		</ModalFrame>
	);
}
