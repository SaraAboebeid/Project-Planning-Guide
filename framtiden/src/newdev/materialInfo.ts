/* What each building material is, in plain words (2026-12-03): shown from the ⓘ next to a
   layer in the build-up editor and in the options' explanations. Wood types are what the
   library assumes (its density and Boverket climate-database factor), not a product choice. */

export const MATERIAL_INFO: Record<string, string> = {
  // Insulation
  gw: "Glass wool: soft mats of fine glass fibres (largely recycled glass), fitted between the studs or joists. Light and cheap.",
  gw_facade: "Glass wool facade board: a stiffer, denser glass-wool board fixed on the outside of the wall, under the cladding.",
  gw_blown: "Blown glass wool: loose glass-wool fibres blown in a thick layer onto the attic floor.",
  sw: "Stone wool: mats of fibres spun from melted stone (basalt). Like glass wool but heavier, and very fire-safe.",
  sw_facade: "Stone wool facade board: rigid stone-wool board on the outside of the wall; it can carry render directly on it.",
  sw_roof: "Stone wool roof board: dense, walkable stone-wool board for flat roofs, under the roofing felt.",
  eps: "EPS (expanded polystyrene, 'cellplast'): white foam board of fused beads. Cheap; used under ground slabs and behind render.",
  xps: "XPS (extruded polystyrene): a denser, closed foam board that tolerates moisture and load - typical under slabs and foundations.",
  pir: "PIR board (polyisocyanurate): rigid foam faced with foil. Insulates about 40 % better than wool, so the wall can be thinner.",
  cellulose: "Cellulose: shredded recycled newspaper, blown into the cavity or onto the attic floor. Low carbon.",
  woodfibre: "Wood fibre insulation: boards or mats of pressed spruce and pine fibres from sawmill leftovers. Low carbon; buffers moisture.",
  // Structure
  clt: "CLT, cross-laminated timber ('KL-trä'): solid panels of spruce boards glued in 3-7 layers, each layer crosswise to the one below. Stiff enough for walls and floors of apartment blocks, made to size in a factory, and the wood stores carbon.",
  concrete: "Cast concrete: concrete poured on site in formwork, with reinforcing steel. Strong and heavy; cement makes it carbon-intensive.",
  precast: "Precast concrete: concrete elements cast in a factory and lifted into place - quicker on site than casting.",
  aac: "Lightweight concrete ('lättbetong', AAC): concrete full of tiny air bubbles. Light, insulates on its own, easy to cut.",
  brick: "Brick masonry: fired-clay bricks laid in mortar as a load-bearing wall.",
  // Boards
  gypsum: "Gypsum board ('gipsskiva'): plaster between paper sheets - the indoor wall surface; also protects against fire.",
  gypsum_sheath: "Exterior gypsum (wind) board: a moisture-resistant gypsum board on the outside of the insulation that keeps wind out of it.",
  plywood: "Plywood: thin veneers of spruce or birch glued crosswise into a stiff board.",
  osb: "OSB (oriented strand board): large flat wood chips pressed and glued into a board; often bracing in timber walls.",
  screed: "Screed: a thin cement layer on top of a floor slab - makes it level and helps against footfall sound.",
  // Cladding and outer layers
  wood_clad: "Timber cladding ('träpanel'): boards of spruce or pine, usually about 22 mm, nailed on battens with an air gap behind; painted or left to grey. Counted with Boverket's figure for sawn softwood.",
  fibrecement: "Fibre-cement cladding: thin, hard boards of cement reinforced with fibres. Durable and needs little maintenance.",
  render: "Render ('puts'): a thin mortar plaster applied directly on insulation or masonry - the classic smooth or textured facade.",
  brick_clad: "Brick facing ('fasadtegel'): an outer leaf of brick with an air gap behind it - only cladding, it carries nothing.",
  steel_clad: "Steel sheet cladding: thin profiled, painted steel sheets.",
  membrane: "Roofing felt (bitumen): the waterproof layer on a flat roof or under the roof covering.",
  vent_gap: "Ventilated air gap on battens: an air space behind the cladding so it can dry. Layers outside it don't count towards the U-value.",
};

/** The structural frames, in plain words. */
export const FRAME_INFO: Record<string, string> = {
  concrete: "Concrete frame: the floors and load-bearing walls are concrete, cast on site or precast in a factory. The most common way to build Swedish apartment blocks.",
  clt: MATERIAL_INFO.clt!,
  timber_frame: "Timber frame ('regelstomme'): walls of slim spruce studs about 600 mm apart, with insulation between them - the usual way to build houses, also used for smaller apartment blocks.",
};
