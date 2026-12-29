// The fixed choices a group is described with. No browser or network code here,
// so page templates can import it at build time.
export const SUBJECTS = [
    ['maths', 'Maths'], ['science', 'Sciences'], ['programming', 'Programming'], ['languages', 'Languages'],
    ['writing', 'Writing'], ['exams', 'Exam prep'], ['other', 'Other']
] as const;
export const CAMERAS = [['optional', 'Cameras optional'], ['on', 'Cameras on'], ['off', 'Cameras off']] as const;
export const VIBES = [['quiet', 'Quiet'], ['chatty', 'Chatty']] as const;
// When a quiet board suggests hosting: eight this evening, or tomorrow's once it's too late for people to see it.
export function nextEvening(now = new Date()) {
    const start = new Date(now);
    start.setDate(now.getDate() + (now.getHours() < 19 ? 0 : 1));
    start.setHours(20, 0, 0, 0);
    return start;
}
export const labelOf = (list: readonly (readonly [string, string])[], id: string) => list.find(([value]) => value === id)?.[1] ?? '';
