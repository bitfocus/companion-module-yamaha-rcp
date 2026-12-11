// Pure helpers for channel references and custom fader banks. Kept free of runtime imports so they can be unit tested
// directly with `node --test`.

const CHANNEL_TYPES = ['InCh', 'StInCh', 'Mix', 'Mtrx', 'DCA', 'St'] as const
export type ChannelType = (typeof CHANNEL_TYPES)[number]
export type ChannelParam = 'Fader/On' | 'Fader/Level' | 'Label/Name' | 'Label/Color'

export interface ChannelRef {
	type: ChannelType
	index: number // 0-based X index for the RCP address
}

export interface CustomFaderSection {
	id: string // RCP address of the SourceCh parameter
	label: string
	banks: number
	faders: number
}

export const CUSTOM_FADER_FEEDBACK = {
	On: 'CustomFader_On',
	State: 'CustomFader_State',
	Color: 'CustomFader_Color',
	Name: 'CustomFader_Name',
	Level: 'CustomFader_Level',
	Source: 'CustomFader_Source',
} as const

export const CUSTOM_FADER_ACTION = {
	On: 'CustomFader_On',
	Level: 'CustomFader_Level',
} as const

// Console names for numbered mono channels, e.g. "CH12" or "MIX3"
const NAMED_TYPES: Record<string, ChannelType> = { CH: 'InCh', MIX: 'Mix', MTRX: 'Mtrx', DCA: 'DCA' }
const NAMED_CHANNEL = new RegExp(`^(${Object.keys(NAMED_TYPES).join('|')})(\\d+)$`)
const CHANNEL_PARAM_ADDRESS = new RegExp(`^MIXER:Current/(?:${CHANNEL_TYPES.join('|')})/(.+)$`)

/** Assignments that are valid on the console but aren't a channel the module can control */
export const NON_CHANNEL_SOURCES = new Set(['NO ASSIGN', 'CUE', 'MONI', 'SEL CH', 'SEND MASTER'])

/** Map a custom fader assignment (as reported by the console) to the channel it controls. */
export function parseChannelSource(source: unknown): ChannelRef | undefined {
	const src = String(source ?? '')
		.trim()
		.toUpperCase()
	let m: RegExpExecArray | null

	if ((m = NAMED_CHANNEL.exec(src))) return { type: NAMED_TYPES[m[1]], index: Number(m[2]) - 1 }
	// Stereo inputs are addressed per side; a linked pair ("ST IN 1") is controlled through its L channel
	if ((m = /^ST IN (\d+)([LR]?)$/.exec(src))) {
		return { type: 'StInCh', index: (Number(m[1]) - 1) * 2 + (m[2] === 'R' ? 1 : 0) }
	}
	switch (src) {
		case 'ST':
		case 'ST L':
			return { type: 'St', index: 0 }
		case 'ST R':
			return { type: 'St', index: 1 }
		case 'MONO':
			return { type: 'St', index: 2 }
	}
	return undefined // NON_CHANNEL_SOURCES, or something unrecognised
}

export function channelAddress(ref: ChannelRef, param: ChannelParam): string {
	return `MIXER:Current/${ref.type}/${param}`
}

/** Which custom fader feedbacks need re-checking when a value at this address changes. */
export function customFaderFeedbacksFor(address: string): string[] {
	if (address.includes('/CustomFaderBank/')) return Object.values(CUSTOM_FADER_FEEDBACK)

	const m = CHANNEL_PARAM_ADDRESS.exec(address)
	switch (m?.[1]) {
		case 'Fader/On':
			return [CUSTOM_FADER_FEEDBACK.On, CUSTOM_FADER_FEEDBACK.State]
		case 'Fader/Level':
			return [CUSTOM_FADER_FEEDBACK.Level]
		case 'Label/Name':
			return [CUSTOM_FADER_FEEDBACK.Name]
		case 'Label/Color':
			return [CUSTOM_FADER_FEEDBACK.Color]
	}
	return []
}

/** The custom fader bank sections the loaded parameter list exposes (CL/QL only; the list covers both consoles). */
export function customFaderSections(
	cmds: ReadonlyArray<{ Address: string; X: number | string; Y: number | string; RW: string }>,
): CustomFaderSection[] {
	const sections: CustomFaderSection[] = []
	for (const cmd of cmds) {
		const m = /^(\w+):Current\/CustomFaderBank\/(?:(.+)\/)?SourceCh$/.exec(cmd.Address)
		if (!m || !cmd.RW.includes('r')) continue
		const [, console, part] = m
		const label = part === undefined ? 'Custom Faders' : part === 'Master' ? 'Master' : `Bay ${part.replace('/', ' ')}`
		sections.push({
			id: cmd.Address,
			label: `${console}: ${label}`,
			banks: Math.max(Number(cmd.X), 1),
			faders: Math.max(Number(cmd.Y), 1),
		})
	}
	return sections.sort((a, b) => a.label.localeCompare(b.label))
}
