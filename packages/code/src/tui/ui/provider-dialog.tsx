import { ProviderConnectFlow, type ProviderConnectFlowProps } from './provider-connect-flow.js';

export type ProviderDialogProps = Omit<ProviderConnectFlowProps, 'onBack' | 'onboarding'>;

/**
 * Standalone provider dialog. The onboarding wizard uses `ProviderConnectFlow`
 * directly so Escape and the Setup n/5 titles belong to the wizard frame.
 */
export function ProviderDialog(props: ProviderDialogProps) {
	return <ProviderConnectFlow {...props} />;
}
