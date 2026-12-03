// The items a balloon decoration is built from, as the cost book and the photo reader name them.
// unit 'piece': priced per piece seen; 'job': one per decoration (transport, labour, small items).
const KINDS = [
  ['balloon', 'Balloons (plain, pastel, metallic)', 'piece'],
  ['chrome_balloon', 'Chrome balloons', 'piece'],
  ['foil_balloon', 'Foil balloons (hearts, stars, numbers, characters)', 'piece'],
  ['frame', 'Frames / stands (ring, n-frame, arch)', 'piece'],
  ['flex', 'Printed flex backdrop', 'piece'],
  ['curtain', 'Curtains / shimmer walls', 'piece'],
  ['cutout', 'Cut-outs / standees', 'piece'],
  ['neon_sign', 'Neon sign', 'piece'],
  ['led_letter', 'LED / marquee letters', 'piece'],
  ['marquee_number', 'Light-up number', 'piece'],
  ['focus_light', 'Focus lights', 'piece'],
  ['cake_stand', 'Cake stands / plinths', 'piece'],
  ['banner', 'Banner / bunting', 'piece'],
  ['props', 'Other props (teddy, flowers, toys)', 'piece'],
  ['consumables', 'Tapes, ribbon, tools, pump', 'job'],
  ['food', 'Tiffin / meals', 'job'],
  ['transport', 'Transport', 'job'],
  ['labour', 'Boys / labour charges', 'job'],
].map(([key, label, unit]) => ({ key, label, unit }));

const BY_KEY = new Map(KINDS.map((k) => [k.key, k]));
const PIECE_KINDS = KINDS.filter((k) => k.unit === 'piece').map((k) => k.key);
const JOB_KINDS = KINDS.filter((k) => k.unit === 'job').map((k) => k.key);

module.exports = { KINDS, BY_KEY, PIECE_KINDS, JOB_KINDS };
