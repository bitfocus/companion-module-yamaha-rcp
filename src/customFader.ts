import rcpNames from '../rcpNames.json' with { type: 'json' }
import { combineRgb } from '@companion-module/base'
import varFuncs from './variables.js'
import {
	CUSTOM_FADER_ACTION,
	CUSTOM_FADER_FEEDBACK,
	NON_CHANNEL_SOURCES,
	channelAddress,
	customFaderSections,
	parseChannelSource,
} from './channels.js'
import type { ChannelParam, ChannelRef, CustomFaderSection } from './channels.js'
import type {
	YamahaActionDefinitionDraft,
	YamahaActionOptions,
	YamahaFeedbackDefinitions,
	YamahaInputField,
	YamahaInstance,
	RcpCommand,
	RcpMessage,
	RcpOptions,
} from './types.js'

interface ResolvedSlot {
	source: string | undefined // undefined until the console has reported the assignment
	channel: ChannelRef | undefined // undefined for NO ASSIGN or a source that isn't a channel (CUE, MONI, …)
	label: string | undefined
}

const UNRESOLVED: ResolvedSlot = { source: undefined, channel: undefined, label: undefined }

// Diagnostics for the client test build, aimed at what is still unverified on real hardware. Downgrade to debug or
// remove before the upstream PR.
const LOG = '[CustomFader]'
const loggedOnce = new Set<string>()
let lastRequestAt = 0 // when a custom fader value was last missing (and so requested), to attribute console errors

function logOnce(instance: YamahaInstance, level: 'info' | 'warn', key: string, message: string) {
	if (loggedOnce.has(key)) return
	loggedOnce.add(key)
	instance.log(level, `${LOG} ${message}`)
}

function slotLabel(section: CustomFaderSection, bank: number, fader: number) {
	return `${section.label}${section.banks > 1 ? ` bank ${bank + 1}` : ''} fader ${fader + 1}`
}

/** Log each custom fader assignment the module learns, and where it came from. */
export function logCustomFaderAssignment(instance: YamahaInstance, cmd: RcpMessage | RcpOptions): void {
	if (!cmd.Address.includes('/CustomFaderBank/')) return
	const section = getCustomFaderSections().find((s) => s.id == cmd.Address)
	if (!section) return
	const origin =
		(cmd as RcpOptions).prefix == 'set'
			? 'set from this connection'
			: (cmd as RcpMessage).Status == 'NOTIFY'
				? 'console change'
				: 'requested'
	instance.log('info', `${LOG} ${slotLabel(section, Number(cmd.X), Number(cmd.Y))} = "${cmd.Val}" (${origin})`)
}

/** The console's ERROR replies don't say which request failed, so only flag them while custom fader values are pending. */
export function logCustomFaderConsoleError(instance: YamahaInstance, line: string): void {
	if (Date.now() - lastRequestAt > 2000) return
	logOnce(
		instance,
		'warn',
		`error ${line}`,
		`console replied "${line}" while custom fader values were being requested. If custom fader buttons stay blank, check their section matches this console (CL or QL)`,
	)
}

export const CUSTOM_FADER_OFF_STYLE = { bgcolor: combineRgb(40, 40, 40), color: combineRgb(128, 128, 128) }

// Feedbacks resolve slots on every re-check, so the derived lookups are cached per loaded parameter list
let cache: { cmds: RcpCommand[]; sections: CustomFaderSection[]; byAddress: Map<string, RcpCommand> }

function lookups() {
	const cmds = globalThis.rcpCommands ?? []
	if (cache?.cmds !== cmds) {
		cache = { cmds, sections: customFaderSections(cmds), byAddress: new Map(cmds.map((c) => [c.Address, c])) }
	}
	return cache
}

export function getCustomFaderSections(): CustomFaderSection[] {
	return lookups().sections
}

function slotOptions(sections: CustomFaderSection[]): YamahaInputField[] {
	const multiBank = sections.filter((s) => s.banks > 1).map((s) => `$(options:section) == '${s.id}'`)
	return [
		{
			type: 'dropdown',
			id: 'section',
			label: 'Section',
			default: sections[0].id,
			choices: sections.map((s) => ({ id: s.id, label: s.label })),
		},
		{
			type: 'textinput',
			id: 'bank',
			label: 'Custom Bank',
			default: '1',
			useVariables: true,
			isVisibleExpression: multiBank.length ? multiBank.join(' || ') : 'false',
		},
		{
			type: 'textinput',
			id: 'fader',
			label: 'Fader',
			default: '1',
			useVariables: true,
		},
	]
}

/** Look up what is assigned to a custom fader slot, requesting it from the console if it isn't known yet. */
function resolveSlot(instance: YamahaInstance, options: YamahaActionOptions): ResolvedSlot {
	const section = getCustomFaderSections().find((s) => s.id == options.section)
	if (!section) {
		logOnce(instance, 'warn', `section ${options.section}`, `unknown section "${options.section}"`)
		return UNRESOLVED
	}

	const bank = section.banks > 1 ? parseInt(String(options.bank)) - 1 : 0
	const fader = parseInt(String(options.fader)) - 1
	if (!(bank >= 0 && bank < section.banks && fader >= 0 && fader < section.faders)) {
		logOnce(
			instance,
			'warn',
			`range ${section.id} ${options.bank} ${options.fader}`,
			`${section.label} has no bank "${options.bank}" fader "${options.fader}" (banks 1-${section.banks}, faders 1-${section.faders})`,
		)
		return UNRESOLVED
	}

	const source = instance.getFromDataStore({ Address: section.id, X: bank, Y: fader, Val: '' })
	if (source === undefined) {
		lastRequestAt = Date.now()
		return UNRESOLVED
	}
	const label = slotLabel(section, bank, fader)
	const channel = parseChannelSource(source)
	if (channel === undefined && !NON_CHANNEL_SOURCES.has(String(source).trim().toUpperCase())) {
		logOnce(instance, 'warn', `source ${source}`, `${label} is "${source}", which isn't a channel the module knows`)
	}
	return { source: String(source), channel, label }
}

function channelCmd(instance: YamahaInstance, channel: ChannelRef, param: ChannelParam) {
	const address = channelAddress(channel, param)
	const rcpCmd = lookups().byAddress.get(address)
	if (rcpCmd === undefined || channel.index < 0 || channel.index >= Number(rcpCmd.X)) {
		logOnce(
			instance,
			'warn',
			`param ${address} ${channel.index}`,
			`no ${address} parameter for channel ${channel.index + 1}`,
		)
		return undefined
	}
	return rcpCmd
}

function getChannelValue(instance: YamahaInstance, channel: ChannelRef, param: ChannelParam) {
	const rcpCmd = channelCmd(instance, channel, param)
	if (rcpCmd === undefined) return undefined
	const value = instance.getFromDataStore({ Address: rcpCmd.Address, X: channel.index, Y: 0, Val: '' })
	if (value === undefined) lastRequestAt = Date.now()
	return value
}

function slotSubscribe(instance: YamahaInstance, params: ChannelParam[]) {
	return async (entity: { options: YamahaActionOptions }) => {
		const { channel } = resolveSlot(instance, entity.options)
		if (channel) params.forEach((p) => getChannelValue(instance, channel, p))
	}
}

export function customFaderActions(instance: YamahaInstance): Record<string, YamahaActionDefinitionDraft> {
	const sections = getCustomFaderSections()
	if (sections.length == 0) return {}

	const runOnChannel = (param: ChannelParam, options: YamahaActionOptions) => {
		const { source, channel, label } = resolveSlot(instance, options)
		if (source === undefined) {
			instance.log(
				'warn',
				`${LOG} pressed, but this fader's assignment isn't known yet (not received from the console, or the slot is invalid)`,
			)
			return
		}
		if (channel === undefined) {
			instance.log('info', `${LOG} ${label} is "${source}", nothing to control`)
			return
		}
		const rcpCmd = channelCmd(instance, channel, param)
		if (rcpCmd === undefined) return
		instance.addToCmdQueue({
			Address: rcpCmd.Address,
			X: channel.index,
			Y: 0,
			Val: String(options.Val ?? ''),
			Rel: !!options.Rel,
			prefix: 'set',
		})
	}

	return {
		[CUSTOM_FADER_ACTION.On]: {
			name: 'Custom Fader: On',
			options: [
				...slotOptions(sections),
				{
					type: 'dropdown',
					id: 'Val',
					label: 'State',
					default: 'Toggle',
					choices: [
						{ id: 1, label: 'On' },
						{ id: 0, label: 'Off' },
						{ id: 'Toggle', label: 'Toggle' },
					],
				},
			],
			optionsToMonitorForSubscribe: ['section', 'bank', 'fader'],
			subscribe: slotSubscribe(instance, ['Fader/On']),
			callback: async (action) => runOnChannel('Fader/On', action.options),
		},
		[CUSTOM_FADER_ACTION.Level]: {
			name: 'Custom Fader: Level',
			options: [
				...slotOptions(sections),
				{ type: 'textinput', id: 'Val', label: 'Level (dB or -Inf)', default: '0', useVariables: true },
				{ type: 'checkbox', id: 'Rel', label: 'Relative', default: false },
			],
			optionsToMonitorForSubscribe: ['section', 'bank', 'fader'],
			subscribe: slotSubscribe(instance, ['Fader/Level']),
			callback: async (action) => runOnChannel('Fader/Level', action.options),
		},
	}
}

export function customFaderFeedbacks(instance: YamahaInstance): YamahaFeedbackDefinitions {
	const sections = getCustomFaderSections()
	if (sections.length == 0) return {}
	const options = slotOptions(sections) as any

	const channelValue = (fbOptions: YamahaActionOptions, param: ChannelParam) => {
		const { channel } = resolveSlot(instance, fbOptions)
		return channel ? getChannelValue(instance, channel, param) : undefined
	}

	return {
		[CUSTOM_FADER_FEEDBACK.On]: {
			type: 'boolean',
			name: 'Custom Fader: On',
			description: 'Whether the channel on a custom fader is on or off',
			defaultStyle: CUSTOM_FADER_OFF_STYLE,
			options: [
				...options,
				{
					type: 'dropdown',
					id: 'Val',
					label: 'State',
					default: 0,
					choices: [
						{ id: 1, label: 'On' },
						{ id: 0, label: 'Off' },
					],
				},
			],
			callback: async (feedback) => {
				const data = channelValue(feedback.options, 'Fader/On')
				return data !== undefined && Number(data) == Number(feedback.options.Val)
			},
		},
		[CUSTOM_FADER_FEEDBACK.State]: {
			type: 'value',
			name: 'Custom Fader: On/Off State',
			description: 'ON or OFF for the channel on a custom fader (empty when unassigned)',
			options,
			callback: async (feedback) => {
				const data = channelValue(feedback.options, 'Fader/On')
				return data === undefined ? null : Number(data) == 1 ? 'ON' : 'OFF'
			},
		},
		[CUSTOM_FADER_FEEDBACK.Color]: {
			type: 'boolean',
			name: 'Custom Fader: Channel Color',
			description: 'Whether the channel on a custom fader has this console colour',
			defaultStyle: { color: rcpNames.chColorRGB.Blue.color, bgcolor: rcpNames.chColorRGB.Blue.bgcolor },
			options: [
				...options,
				{ type: 'dropdown', id: 'Val', label: 'Color', default: 'Blue', choices: rcpNames.chColors },
			],
			callback: async (feedback) => channelValue(feedback.options, 'Label/Color') == feedback.options.Val,
		},
		[CUSTOM_FADER_FEEDBACK.Name]: {
			type: 'value',
			name: 'Custom Fader: Channel Name',
			description: 'Name of the channel on a custom fader (empty when unassigned)',
			options,
			callback: async (feedback) => {
				const { source, channel } = resolveSlot(instance, feedback.options)
				if (source === undefined) return null
				if (channel === undefined) return source == 'NO ASSIGN' ? '' : source
				return getChannelValue(instance, channel, 'Label/Name') ?? null
			},
		},
		[CUSTOM_FADER_FEEDBACK.Level]: {
			type: 'value',
			name: 'Custom Fader: Fader Level',
			description: 'Fader level in dB of the channel on a custom fader',
			options,
			callback: async (feedback) => {
				const { channel } = resolveSlot(instance, feedback.options)
				if (channel === undefined) return null
				const data = getChannelValue(instance, channel, 'Fader/Level')
				if (data === undefined) return null
				return varFuncs.formatFeedbackValue({ Address: channelAddress(channel, 'Fader/Level') }, data)
			},
		},
		[CUSTOM_FADER_FEEDBACK.Source]: {
			type: 'value',
			name: 'Custom Fader: Assignment',
			description: 'What is assigned to a custom fader, as the console names it (e.g. CH12, MIX3, NO ASSIGN)',
			options,
			callback: async (feedback) => resolveSlot(instance, feedback.options).source ?? null,
		},
	}
}
