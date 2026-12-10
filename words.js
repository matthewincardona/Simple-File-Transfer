// Word list for session passphrases: short, common, easy to type and say aloud.
// Duplicates are removed at load; the count sets the passphrase strength (3 words from N gives N^3 combinations).
const RAW = `
able acid acorn actor adapt admit adobe adult agent agile aisle alarm album alert alien alley allow alloy almond aloe alpha alpine amber amble amend ample angel anger angle ankle apple apply apron arbor arch arena argue arrow artist ashen aspen atlas atom attic audio auto autumn avid award awake axis
bacon badge bagel baker balmy bamboo banjo banner barn basil basin batch beach beacon beam bean bear beaver bedrock beech beetle begin bell bench berry birch bison blade blanket blaze blend bliss block bloom blossom blue blush board boat bonus boost booth border boulder bounty bowl brave bread breeze brick bridge brief bright brisk broad bronze brook broom brush bubble bucket buddy budget buffalo bugle bunny burrow butter button buzz
cabin cable cactus cadet camel cameo camp canal candle candy canoe canvas canyon cape captain carbon cargo carpet carrot cartoon carve castle cedar cello chalk champ chapel charm chart cheer cheese cherry chess chest chime chirp chorus cider cinema circle citrus civic clam clay clever cliff climb clock cloud clover coach coast cobalt cocoa coconut comet comic coral cosmic cotton couch cougar count cozy crab cradle craft crane crater crayon creek crest cricket crisp crown cruise crumb crystal cube cupcake curl curve cycle cypress
daisy dance dandy dawn deck decoy delta denim depot desert desk dial diary dime diner dingo disco ditto dive dock dolphin domain donut double dove dragon drama drift drill drum dune dusk dust
eager eagle early earth easel echo eclipse eddy edge elbow elder elm ember emerald empire enamel energy engine envoy epic equal escape essay ethic event evoke exact exile extra
fable fabric falcon fancy fargo farm feast feather fencer fern ferry festive fiber fiddle field fiesta figure filter finch fiord fire flag flame flannel flash flicker flint float flock flora flour flute focus foggy folk forest forge fossil fox frame fresh frost fruit fudge fungi
gadget galaxy gallop game garden garlic gator gecko gem genie gentle geyser giant ginger giraffe glacier glade glass glide globe glow gnome goat gold golf goose gopher gorge gospel grace grain granite grape graph grass gravel gravy great green grid griffin grill grove guava guide guitar gully gust
habit hail hammer hamster harbor harp harvest hatch haven hawk hazel heart hearth hedge helium helmet hemp herb heron hickory hidden hiker hill hippo hobby hockey holly honey hoop horizon horse hotel hound humble hummus husky hybrid
icicle icon idea igloo image inch index indigo ink inlet input iris iron island ivory ivy
jacket jade jaguar jam jasmine jazz jelly jersey jester jetty jewel jigsaw jingle jockey jolly journal joy judge juice jumbo jungle juniper jury
kale kayak kazoo kelp kernel kettle key kiln kind kingdom kiosk kite kitten kiwi knack knight knot koala
label ladder lagoon lake lamp lantern laptop larch lark laser latch lava lawn layer leaf ledge legend lemon lentil level lever lilac lily lime linen lion liquid lizard llama lobby lobster locket lodge lofty logic lotus lucky lumber lunar lunch lynx lyric
macaw magnet maple marble march marsh mason meadow medal melody melon mentor merit meteor metro mild mill mimic mint mirror mist mocha model molar monk moose morning mosaic moss motel motor mount muffin mule mural museum music mustard myth
nacho napkin narrow nature navy nectar needle neon nest nickel night nimble noble noodle north notch novel nugget nutmeg nylon
oak oasis oat ocean octave olive omega onion onyx opal open opera orange orbit orchard orchid organ origin osprey otter outer outpost oven owl oxide oyster
paddle pagoda palace palm panda panel panther paper parade parcel parrot pasta pastel patch path peach peak peanut pearl pebble pecan pedal pelican penguin pepper perch piano picnic pilot pine pinto pioneer pirate pistol pixel pizza plain planet plank plaza plum plume poem polar polka pond pony poppy porch portal potato pottery prairie prism prize pulse pumpkin puppet puzzle
quail quarry quartz quest quick quiet quilt quince quota
rabbit raccoon radar radio radish raft rain rally ramp ranch range rapid raven razor ready recipe reef relay relic remedy rhino rhythm ribbon rice ridge rifle ripple river road robin robot rocket rodeo roof rookie rose rover royal ruby rudder rugby ruler rumble rustic
saddle saffron saga sail salad salmon salsa salt sample sand sapphire satin saucer savory scale scarf scout scroll season sequel shadow shark shell sheriff shield shore signal silk silver siren skate sketch sky slate sleet slope smoke snack snail snow soap socket sofa solar sonnet spark sparrow spice spider spiral splash spoon spring spruce squash squid stable stamp star steam steel stone stork storm stream studio summit sunny sunset surf swamp swan sweater swift syrup
table taco tadpole tailor talon tango tank tapir target tavern teacup temple tennis tent thicket thistle thunder ticket tiger timber tinsel toast token tomato topaz torch totem toucan tower trail tram trellis tribe trout truffle trumpet tulip tundra tunnel turkey turnip turtle tusk tweed twig twin
umber umbra uncle unicorn union unity upbeat uplift urban utopia
valley valve vapor vault velvet venture verse vessel vest vine vinyl violet violin viper visor vista vivid vocal voyage
wafer waffle wagon walnut walrus wander warden wasabi water wave wax wealth weasel willow window winter wizard wolf wombat wonder wool world wren
yacht yak yarn yearly yellow yeti yodel yogurt yonder
zebra zen zenith zephyr zero zest zigzag zinc zipper zodiac zone
`;

module.exports = [...new Set(RAW.split(/\s+/).filter(Boolean))];
