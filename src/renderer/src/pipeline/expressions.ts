// Expression presets: the chip label the user sees and the prompt sent to the image model.
// Describe what moves on the face, not the emotion (emotion words come back exaggerated).
export const EXPR_PROMPT: Record<string, string> = {
  にっこり: 'both eyes close into smiling arcs: each eye becomes one upward-curved lash line (an upside-down U), as thick and as wide as the upper lash line now; the mouth corners lift into a soft closed-mouth smile; light pink blush on the cheeks',
  びっくり: 'the eyes open a little wider showing more white around the irises, the eyebrows rise, the mouth opens into a small round "o" no wider than the closed mouth',
  てれ: 'a band of pink blush across both cheeks and the nose with a few short diagonal blush lines, the upper eyelids lower a little and the irises look slightly down to the side, the mouth is a small slightly wavy closed line',
  むっ: 'the inner ends of the eyebrows lower and move together, the upper eyelids lower slightly, the cheeks puff out a little, the mouth is a small short line pressed shut',
  かなしい: 'the inner ends of the eyebrows rise, the upper eyelids droop slightly, the eyes get a thin wet shine along the lower lid, the mouth corners turn slightly down',
  ウインク: 'the left eye (on the viewer side) closes into one curved lash line, the right eye stays open, the mouth corners lift into a soft closed-mouth smile'
}


const LABEL_OF = Object.fromEntries(Object.entries(EXPR_PROMPT).map(([k, v]) => [v, k]))

/** Display name for an expression stored under its prompt (presets); custom names stay as they are. */
export function exprLabel(name: string) {
  return LABEL_OF[name] ?? name
}
