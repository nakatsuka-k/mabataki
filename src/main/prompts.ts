// Parts drawn one at a time on a flat key backdrop, instead of cutting them out of the illustration (the method of
// Keshin2D Unlimited's partsgen, MIT): cut lines through hair always look jagged, a drawn part has the artist's edges
// and the hidden areas are drawn rather than smeared. The hairless image comes first; the rest builds on it.
export type KeyColour = 'green' | 'magenta'

/**
 * `part` may carry options after "?": `guide` (the last image marks the part: in colour inside a red outline, the
 * rest greyed out) and `len=<jaw|neck|chest|waist|long>` (how long the illustration's hair is).
 */
export function partPrompt(spec: string, key: KeyColour): string {
  const [part, opt = ''] = spec.split('?')
  const o = new URLSearchParams(opt)
  let p = partPromptBase(part, key)
  if (o.has('guide'))
    p +=
      ' The last image is the same picture with the part to keep marked: it is shown in colour inside a red outline, and ' +
      'everything greyed out is NOT part of it. Keep exactly that part (completed where something covered it), nothing else.'
  if (o.has('ref'))
    p +=
      ' The last image shows the hair that is visible in the picture, on its own: where the back hair shows, it keeps ' +
      'exactly that outline, length and width. Draw it complete behind the head, the neck and the body (hidden there ' +
      'in the picture) as one continuous surface of hair, but never longer or wider than in that image.'
  const len = o.get('len')
  if (len) {
    const L: Record<string, string> = {
      jaw: 'short: it ends at the jawline, no longer',
      neck: 'it ends around the neck and the top of the shoulders, no longer',
      chest: 'it reaches down to the chest, no longer',
      waist: 'it reaches down to the waist',
      long: 'it is very long, past the waist'
    }
    p += ` In the illustration the hair is ${L[len] ?? len}: draw it exactly that long.`
  }
  return p
}

function partPromptBase(part: string, key: KeyColour): string {
  const bg = key === 'green' ? 'solid flat pure green #00FF00' : 'solid flat pure magenta #FF00FF'
  const rules =
    'Rules: one finished illustration in the same art style (same line weight and line colour, same cel shading and highlights). ' +
    'Same canvas and aspect ratio as the first image. Do not move, resize or rotate anything that is kept: every kept shape, line and ' +
    'colour stays exactly where it is in the first image. Parts you draw in because they were hidden get the same detail and shading as ' +
    'the visible parts, never a blur or a flat fill. Do not add anything that is not in the original. ' +
    `Background: ${bg} everywhere, completely flat, no shadow, no floor, no glow, no text.`
  switch (part) {
    case 'nohair':
      return (
        'The image is a character illustration. Redraw it with ALL hair removed: bangs, the hair on top of the head, side locks, ' +
        'the long back hair and every strand over the shoulders, chest, arms and back, plus everything attached to the hair ' +
        '(ribbons, bows, hair clips, hair ornaments) and everything worn on the head (hats, headbands, animal ears, horns, halos). The head becomes a smooth round bald head in skin colour above the hairline, ' +
        'with a natural skull shape. Draw everything the hair was hiding: the whole forehead, both eyebrows from end to end, temples, ' +
        'both ears, cheeks, the neck, shoulders, the collar and the clothes underneath. Remove the shadows the hair cast on skin and ' +
        'clothes. The face (eyes, eyebrows, nose, mouth, blush), face outline, neck, body, arms, hands and clothes keep exactly the same ' +
        `position, size, shape, colour and lines. Same expression. ${rules}`
      )
    case 'hairFront':
      return (
        'Image 1 is the finished character. Image 2 is the same character with all hair removed. Draw ONLY the front hair, alone: ' +
        'the bangs over the forehead, the hair covering the top of the head, and the side locks that hang down beside the face in ' +
        'front of the ears and cheeks, together with the ribbons, bows and clips that are fastened to this hair. Do NOT draw the face, ' +
        'head skin, ears, neck, body, clothes, or the back hair (the long hair behind the head and behind the shoulders). The front hair ' +
        'covers the top of the head from the crown to the forehead and temples with no gaps. Draw every strand complete from root to ' +
        'tip, including parts that were hidden. Where the face showed between strands, show the background. The visible strands keep ' +
        'exactly the same shape, tips, length, position and colour as in image 1: draw only strands that are in image 1, never make a ' +
        'strand longer, and never put hair over the face, eyes or mouth where image 1 shows skin. The finished image shows hair and ' +
        `the background only: no skin, no face, no clothes, no outline of the body. ${rules}`
      )
    case 'hairBack':
      return (
        'Image 1 is the finished character. Image 2 is the same character with all hair removed. Draw ONLY the back hair, alone: ' +
        'the hair behind the head and all the long hair that falls behind the head, neck and shoulders and hangs down. Do NOT draw ' +
        'the face, head, neck, body, clothes, the bangs, the hair on top of the head, the side locks in front of the face, or ' +
        'ribbons and clips. Everything the head, neck, body and front hair were hiding is drawn as hair too: behind the head it is ' +
        'one continuous surface of hair with no hole, following the round shape of the head; behind the neck and shoulders the hair ' +
        'surface continues. The outer silhouette, strand tips, length and colour stay exactly as in image 1 (a little darker, as it is ' +
        'behind): the back hair is only as long and as wide as the hair in image 1. Short hair stays short; never extend the hair past ' +
        'the outline it has in image 1. The finished image shows hair and the background only: no skin, no face, no clothes, no ' +
        `outline of the body. ${rules}`
      )
    case 'hairBackKeep':
      // the back hair asked as an edit (keep it, paint the rest): it stays in place and as long as it is, and the
      // part hidden behind the head, neck and body is continued underneath
      return (
        'Edit this exact image: keep ONLY the back hair: the hair behind the head and the long hair that falls behind the ' +
        `neck, shoulders and body, exactly as it is (same length, same outline, same colour). Paint ${bg} over: the face, ` +
        'skin, ears, the bangs over the forehead, the locks that hang in front of the face, shoulders or chest, ribbons, ' +
        'clips and hats, the neck, body, clothes, arms, legs and the background. Where the head, the neck, the body, the arms ' +
        'or the front locks covered the back hair, continue the back hair underneath as one continuous surface of hair (so ' +
        'it is complete behind the head and behind the body), ending where it ends in the picture. Never make it longer or ' +
        'wider than the hair that shows. Do not move or resize anything.'
      )
    case 'hairFrontKeep':
      // the front hair is the topmost hair and almost all of it shows in the illustration: asked as an edit (keep it,
      // paint the rest) it comes back with the artist's own lines and in place, which drawing it "alone" often does not
      return (
        'Edit this exact image: keep ONLY the front hair exactly as it is: the bangs over the forehead, the hair on top of the ' +
        'head, and the locks that hang down beside the face and over the shoulders in front of the body. Paint everything else ' +
        `${bg}: the face, skin, ears, neck, body, clothes, the background, the long back hair that is behind the head and behind ` +
        'the body, and anything worn in the hair (ribbons, clips, hats) — where such a thing covered the front hair, continue the ' +
        'hair underneath it. Do not move, redraw or restyle the kept hair: same lines, colours and position.'
      )
    case 'accessories':
      // asked as an edit of the illustration (keep these, paint the rest): image models isolate a small part far more
      // reliably that way than when asked to draw it "alone", and it stays exactly in place
      return (
        'Edit this exact image: keep ONLY the things worn in the hair or on the head (ribbons, bows, hair clips, hairpins, ' +
        'scrunchies, headbands, hats, animal ears, horns, halos), exactly as they are, same position, size and colour, and paint ' +
        `everything else ${bg}: all hair, the face, the head, the body, clothes, glasses, earrings, necklaces and the background. ` +
        'Do not move, redraw or add anything. Where hair crossed in front of a ribbon or hat, complete that piece underneath in the ' +
        `same style. If nothing is worn in the hair or on the head, paint the whole image ${bg}.`
      )
    case 'body':
      return (
        'The image is a character with no hair. Keep ONLY the neck and everything below it: neck, shoulders, body, clothes, arms, ' +
        'hands. Remove the whole head (face, chin, ears, bald head) and paint background where it was; also remove wings and a tail ' +
        'if there are any, drawing the body and clothes behind them. Extend the neck upward where ' +
        'the chin was hiding it, a little above the chin: continue both neck outlines straight up, exactly as wide as the visible neck ' +
        '(a narrow cylinder, not a head shape), with the same skin colour and shading, and close the top with a rounded end. Keep the ' +
        'collar complete. Everything ' +
        `kept stays exactly the same position, shape, colour and lines. ${rules}`
      )
    // ---- one complete drawing per layer (nothing is cut out of another part afterwards) ----
    case 'hairBangs':
      // asked as an edit (keep this, paint the rest): image models isolate a piece far more reliably that way
      return (
        'Edit this exact image: keep ONLY the bangs over the forehead and the hair on top of the head down to the temples, ' +
        `exactly as they are. Paint everything else ${bg}: the face, skin, ears, the locks of hair that hang down beside the face ` +
        'below the ears, the long back hair, the body, clothes and the background. Where a ribbon, clip, hat or animal ear covered ' +
        'part of the kept hair, complete the hair underneath in the same style, so the kept hair is one whole piece with its full ' +
        'outline. Do not move, redraw or restyle the kept hair.'
      )
    case 'hairSideL':
    case 'hairSideR': {
      const s = part === 'hairSideL' ? 'LEFT' : 'RIGHT'
      return (
        `Edit this exact image: keep ONLY the lock or locks of hair that hang down beside the face on the ${s} side of the ` +
        `image (the viewer's ${s.toLowerCase()}), in front of the ear and cheek, from the temple down to their tips, exactly as ` +
        `they are. Paint everything else ${bg}: the face, skin, ears, the bangs, the hair on top of the head, the back hair ` +
        'behind the head and shoulders, all hair on the other side, the body, clothes and the background. Where a hand, a ribbon ' +
        'or other hair covered part of the kept lock, complete the lock underneath in the same style, so it is one whole piece ' +
        `with its full outline. If there is no such lock on that side, paint the whole image ${bg}. Do not move or redraw it.`
      )
    }
    case 'upperBody':
      return (
        'Wings and a tail are not part of it (paint them background and draw the body and clothes behind them). ' +
        'Edit this exact image: keep ONLY the neck (it must stay, from the collar up to the chin) and the upper body with the upper clothes at their whole length, down to ' +
        `their own hem (a jacket or hoodie that reaches the hips stays complete). Paint ${bg} over: the whole head (extend ` +
        'the neck a little above the chin instead, exactly as wide as the visible neck, with a rounded top), both arms and ' +
        'both hands with their sleeves from the shoulder seam down, and everything below the hem of the upper clothes (skirt, ' +
        'trousers, legs, shoes) and the background. Where the arms or hands covered the torso, draw the clothes underneath ' +
        'with the same detail; each shoulder ends in a natural rounded line at the sleeve seam. Do not move or restyle anything kept.'
      )
    case 'wingsTail':
      // wings and tails on their own layers (they swing): asked as an edit of the illustration
      return (
        'Edit this exact image: keep ONLY the wings and the tail of the character (also fins, or a second pair of wings), ' +
        `exactly as they are, same position, size and colour. Paint everything else ${bg}: the hair, the head, the face, ` +
        'the body, clothes, arms, legs, ribbons and the background. Where the body, the hair or an arm covered part of a wing ' +
        'or the tail, complete it underneath in the same style, so each is one whole piece with its full outline, reaching ' +
        `to where it grows from the back. If the character has no wings and no tail, paint the whole image ${bg}.`
      )
    case 'torsoFill': {
      // the arms are drawn on their own; the upper body came back with them: their place is marked in a flat colour
      // and filled in (filling a marked area works where "remove the arms" does not)
      const mark = key === 'green' ? 'pure magenta #FF00FF' : 'pure green #00FF00'
      return (
        `This is an upper body on a ${bg} background. The areas painted flat ${mark} are where the arms were. Repaint ` +
        `every ${mark} area: inside the outline of the torso, draw the clothes that are behind the arms, continuing the ` +
        'surrounding clothes, folds, buttons and hems with the same detail, lines and shading; outside the torso (where ' +
        `the arm stuck out past the body), paint ${bg}. Each shoulder ends in a natural rounded line at the sleeve seam. ` +
        `No ${mark} may remain, no arms, no hands, no sleeves. Everything else stays exactly as it is, same position and size.`
      )
    }
    case 'neck':
      // the upper body is often drawn without its neck: the neck as its own small layer (under the head and collar)
      return (
        'Edit this exact image: keep ONLY the neck, exactly as it is: the skin of the neck from the collar up to the chin. ' +
        'Continue it upward under the chin a little, exactly as wide as the visible neck, ending in a rounded top, and ' +
        `continue it downward a little under the collar. Paint everything else ${bg}: the head, face, ears, the collar, ` +
        'clothes, arms, hands, legs and the background. Do not move or resize the neck.'
      )
    case 'lowerBody':
      return (
        'Same size and position as in the picture: never shrink or move it, and draw nothing below the bottom edge of the picture (if the legs leave the picture, they stay cut off there; do not invent feet or shoes). ' +
        'Wings and a tail are not part of it (paint them background and draw the body and clothes behind them). ' +
        'The image is a character with no hair. Keep ONLY the lower body: from the waist down (hips, skirt or trousers, legs, ' +
        'socks, shoes). Remove the head, the neck, the upper body above the waist and both arms and hands, and paint background ' +
        'there. Where the arms, the hands or the hem of the upper clothes covered the lower body, draw what is underneath. ' +
        'Continue the lower body upward a little above the waist, with the waistband or the top of the skirt fully drawn, so it ' +
        `fits under the upper body. Everything kept stays exactly the same position, size, shape, colour and lines. ${rules}`
      )
    case 'armL':
    case 'armR': {
      const s = part === 'armL' ? 'LEFT' : 'RIGHT'
      return (
        `Edit this exact image: keep ONLY the arm on the ${s} side of the image (the viewer's ${s.toLowerCase()}) with its ` +
        `sleeve and its hand, from the shoulder seam to the fingertips, exactly as it is. Paint everything else ${bg}: the ` +
        'head, neck, torso, the other arm and hand, the hips, legs and the background. Where the body, hair or the other hand ' +
        'covered part of the kept arm, complete the arm underneath in the same style, so it is one whole piece with its full ' +
        'outline. Do not move, rotate or redraw the arm.'
      )
    }
    case 'bodyNoArms':
      // the torso behind the arms, so the arms can be their own layers and swing (the hidden side of the body is drawn,
      // not smeared): the arms are then the difference to the regular body
      return (
        'The image is a character with no hair. Keep ONLY the neck and the body below it, WITHOUT the arms: remove both arms ' +
        'and both hands completely, sleeves included, from the shoulder seam down, and paint background where they were ' +
        'outside the body. Where the arms or hands covered the torso, the clothes, the skirt or the legs, draw what is ' +
        'underneath: continue the clothes, folds, buttons, pockets, hems and the skirt with the same detail and shading. Each ' +
        'shoulder ends in a natural rounded shoulder line at the sleeve seam. Remove the whole head (face, chin, ears, bald head) ' +
        'and paint background there; extend the neck upward a little above the chin, exactly as wide as the visible neck, with ' +
        'a rounded top. Everything kept (neck, collar, torso, clothes, legs, shoes) stays exactly the same position, size, ' +
        `shape, colour and lines. ${rules}`
      )
  }
  throw new Error('unknown part ' + part)
}
