// Plain, alphabetically sorted modern English and software-engineering lexicon backing the
// heuristic English prose gate (`isEnglishProse`) for AI intent summaries, with no runtime I/O
// or external dependencies. Stored as plain space-separated words so audits and additions stay
// directly readable in diffs. Because this is a deterministic lexicon and cue heuristic rather
// than a full natural-language parser, valid summaries with out-of-lexicon words can trigger a
// retry or fallback, and contrived non-English text using only lexicon words and cues cannot be
// ruled out syntactically.

const PLAIN_LEXICON_LINES = [
  "a aardvark abac abandon abandonment abbreviate abbreviation abide ability ablation able abnormal",
  "abolish abort about above abracadabra abrupt abscissa absence absent absolute absolutize absorb",
  "absorption abstain abstention abstract abstraction absurd abuse abusive abut academic accelerate",
  "acceleration accelerator accelerometer accent accept acceptable acceptably acceptance access",
  "accessibility accessible accessibly accessory accident accidental accidential accommodate",
  "accommodation accompany accomplish accord accordance accordion account accountable accrete accrue",
  "accumulate accumulation accumulator accuracy accurate accusation accuse ace achievable achieve",
  "achievement acknowledge acknowledgeable acknowledgement acknowledgment acme acorn acoustic acquire",
  "acquisition acronym across act actable action actionable actionless activate activation active",
  "activity actor actual actuation acyclic adapt adaptable adaptation adapter adaptive adaptor add",
  "addability addable addend addenda addendum adder addition additional additive additivity addon",
  "address addressee adequacy adequate adhere adherence adjacency adjacent adjective adjudicate",
  "adjudication adjust adjustable adjustment admin administration administrative administrator",
  "admissible admission admit adobe adopt adoptable adopter adoption adoptive advance advancement",
  "advantage adversary adverse advertise advertisement advice advisable advise advisor advisory aes",
  "aesthetically aesthetics affect affiliate affinity affirmative afford affordable afresh after",
  "afterend afterfall aftermark afternoon afterproof afterspring aftertask afterthought afterward",
  "afterwork again against age aged agee agenda agent aggregate aggregation aggregator aggressive",
  "agnostic ago agre agree agreeable agreement ahead ai aid aim air airtight akin alarm alation albeit",
  "album alder alembic alert algebra algorithm algorithmic alias alibi alien align alignment alike",
  "alive all allege allocatable allocate allocation allocator allotment allow allowable allowance",
  "allowlist alloy almond almost alone along alongside aloud alpha alphabet alphabetic alphabetical",
  "alphanumeric alpine already alright also alsoon alt alter alteration alternate alternation",
  "alternative although altitude alto altogether always am amazing amber ambience ambient ambiguity",
  "ambiguous ambitious amend amendable amendment amid amiss among amongst amortize amount amp ampere",
  "ampersand ample amplification amplifier amplify amplitude an anagrams analogous analogue analogy",
  "analyse analysis analytical analytics analyzable analyze anatomy ancestor ancestral ancestry anchor",
  "anchorable ancient ancillary and android anew angel angle angular animal animate animation",
  "anisotropic anneal annex annotate annotation annotator announce announcement announcer annoyance",
  "annoying annular annulus anomaly anon anonymity anonymize anonymous another answer answerable",
  "answerer answerless ant antarctica anthropic anti anticipate anticipation anticipatory anticlockwise",
  "anxious any anybody anyone anything anyway anywhere apache apart apartment apex api apiece apologize",
  "apology apostrophe app apparent appealing appear appearance appease append appendices appendix",
  "appetite apple applicability applicable application applicator applier appoint appointment",
  "apposition appraise appreciate apprise approach appropriate approvable approval approve approver",
  "approximate approximation april apt aqua aquamarine arbiter arbitrary arbitrate arbitration arc",
  "arcade arch archaeology archetype architect architectural architecture archival archive archivist",
  "are area arent argon arguable argue argument aria arise arithmetic arm arms around arrange",
  "arrangement arranger array arrival arrive arrow arrowhead art artefact article artifact artificial",
  "artist as asana ascend ascent ascii aside ask asker asleep aspect aspiration assay assemble",
  "assembler assembly assent assert assertable assertion assertive assess assession assessment assessor",
  "asset assign assignability assignable assignee assignment assist assistance assistant assistive",
  "associate association assume assumption assurance ast asterisk astonishingly astral astride",
  "astronomically asymmetric asymmetry async asynchronous at ate atlas atmospheric atom atomic",
  "atomicity atop attach attachable attachment attack attacker attainable attempt attend attention",
  "attest attestation attic attract attraction attributable attribute attribution audible audibly",
  "audience audio audit audition auditor augment augmentation august auth authentic authenticate",
  "authentication authenticator authenticity author authoritative authority authorizable authorization",
  "authorize authorship auto autocomplete autofocus automat automatic autonomous autonomy autopilot",
  "autosave autotype autumn auxiliary availability available avatar avenue average avoid avoidable",
  "avoidance await awake award aware awareness away awesome awful awkward aws axes axis azimuth azure",
  "baby back backdrop backer backfill background backlog backoff backpressure backspace backstop",
  "backtrack backup backward bad badge badger baffling bag bagel baggage bail bake baker balance",
  "balancer baldly ball ballad ballerina ballot bamboo ban banana band bandbox banjo bank banner bar",
  "bare barer bargain barge bark barley barn barrel barrier barrow barycenter basalt base baseless bash",
  "basic basil basis bask bass bastion batch bate baton battery battle bay bcrypt bdd be beacon beaker",
  "beam bean beanstalk bear bearer beat beaten beautifully because become bed bedrock bee beef beefy",
  "been before beforehand begin beginner begun behalf behave behavior behavioral behind beige belief",
  "believe bell belong below belt bench bend beneath beneficial benefit benign benjamin bent berlin",
  "beside bespeaker bespoke best bet beta betrayal better between bevel beware beyond bias bicycle",
  "bidirectional big bigger biggest bill billable billion bimonthly bin binary bind binder binocular",
  "binomial biography biological biome bios birch bird birth birthday birthless bisect bisection",
  "bisector bison bisque bit bite bitten bitwise biweekly black blacklist blackness blacksmith blade",
  "blake blame blank blanket blast blazing bleed blend bless blind blindness blink blip bloat blob",
  "block blocker blocklist blood blotter blow blown blue bluebird blueprint blunt blur blurb board",
  "bobby bode bodiless body bodyless bogus bold boldness bolt bomb bone bonus book bookkeeping bookmark",
  "bool boom boost boot bootstrap border borderline boring born borne borough borrow boss bot both",
  "bother bottle bottleneck bottom bought boulevard bounce bound boundary bounty bower bowing box boy",
  "brace bracket brain brake bramble branch branchless brand brave bravo breach breadcrumb breadth",
  "break breakage breakdown breaker breakfast breakpoint breath breathe breather bred breed breeze",
  "brevity brew brewer brick bridge bridgehead brief bright brighten brightness bring brisk brittle",
  "broad broadcast broadcaster broaden broader broke broken broker brook brother brotli brought brown",
  "browse browser brush brushable brushy brute bubble buck bucket bud buddy budge budget buff buffer",
  "bug bugginess buggy build buildable builder built bulk bulky bull bulldoze bullet bullhorn bump",
  "bumpy bunch bundle bundler burden burial burl burn burst bury bus busier business bust busy but butt",
  "button buy buzz by bye byname bypass bypath bystander bytecode byword cabinet cache cadence cadmium",
  "cage cake cakey calculate calculation calculator calendar calibrate calibration call callable",
  "callback caller callid calm calmer came camel camera campaign can canary cancel cancelable",
  "cancelation cancellable cancellation cancer candid candidate candy cannot canon canonical",
  "canonicalize cant canvas cap capability capable capacity capital capitalization capitalize capsule",
  "captain caption captive capturable capture car carbon card cardel cardinal care career careful",
  "careless caret cargo carol caroline carriage carrier carry cart carter carve cascade case cask cast",
  "casually casualty cat catalina catalogue catamaran catastrophic catch catchable catchall catchup",
  "categorical categorization categorize category caught causal causality causation cause caution",
  "cautionary cautious caveat cd cdn cease cedar cede ceil celebrate celebration celebratory celery",
  "cell cellar censor census cent center cento central centralize centric centripetal centroid century",
  "cerebra ceremony certain certainty certificate certification certify chain chair chalk chalker",
  "challenge chance chang change changeable changelog channel chapel chapter char character",
  "characteristic charge chargeable charitable charitably chart charter chartreuse chase chat chatter",
  "chatty cheap cheapen cheat check checkable checkbox checker checkin checkout checkpoint checkrow",
  "checksum cheer cheerful cheese chemistry cheng cherry chevron chew child children chill chime china",
  "chip chocolate choice choke chokidar choosable choose chooser chopped chopping chord chordal chore",
  "chose chosen chroma chromatic chrome chromium chronological chronology chunk churn ci cidr cipher",
  "circa circle circuit circular circularity circumcenter circumference circumscribe circumstance",
  "cirrus cisco citable citation cite citizen city claim claimable claimant claimer clamp clang clap",
  "clarification clarify clarity clash class classic classical classification classified classifier",
  "clause claw clay clean cleanable cleaner cleanliness cleanup clear clearable clearance clearer clef",
  "clerk clever cli click clickable client cliff climb climber clincher clip clipper clobber clock",
  "clockwise clogger clone closable close closer closure clothes cloud cloudscape clue cluster clutter",
  "coach coalesce coarse coarsen coat cobalt cockpit cocoa coda code codebase coder codex codify",
  "coefficient coerce coercible coercion coexist coexistence coffee cognitive cohere coherence coherent",
  "cohesive cohort coin coinage coincide coincidence coincident coincidental cold collaborate",
  "collaboration collaborative collaborator collapse collapsible collate collateral collation collator",
  "colleague collect collectable collection collective collector collide collinear collision colon",
  "color colorful colorize column combination combinator combine come comet comfortable comfortably",
  "comic comma command commander comment commentary commenter commercial commission commit commitment",
  "committable committal committer common communicate communication community commute compact",
  "compaction compactness compactor companion company comparable comparative comparator compare",
  "comparison compartment compass compatibility compatible compatibly compensate compensation compete",
  "competent competition competitor compilation compile compiler complain complaint complement",
  "complementary complete completeness completer completion complex complexity compliance compliant",
  "complicate comply component compos compose composer composite composition compositor compound",
  "comprehensible comprehension comprehensive compress compressible compression compressor comprise",
  "compromise compulsory computable computation computational compute computer concatenate",
  "concatenation concave conceal concede conceivable concentrate concentric concept conceptual concern",
  "concession concierge concise conciseness concision conclude concluder conclusion conclusive concrete",
  "concurrency concurrent condemned condense condition conditional conduct conductor cone conference",
  "confidence confident confidential confidentiality config configuration configure confine confinement",
  "confirm confirmable confirmation conflate conflation conflict confluence conform conformance",
  "conformant confound confusable confuse confusingly confusion congested congratulate congratulation",
  "congruential conic conjoin conjunct conjunction conjure connect connectable connection connective",
  "connectivity connector consciously consecutive consensus consent consequence consequent",
  "consequential conservative conserve consider considerably consideration consist consistency",
  "consistent consol console consolidate consolidation consonant consortium conspicuous constant",
  "constituent constitute constitutive constrain constrainable constraint construct constructible",
  "construction constructive constructor consult consumable consume consumer consumption contact",
  "contain container containment contaminate contamination contender contending content contentful",
  "contention contentless contest contestation context contextual contiguity contiguous continent",
  "contingent continually continuation continue continuity continuous contour contract contraction",
  "contractual contradict contradiction contradictory contrary contrast contravariant contribute",
  "contribution contributor contrivance contrive control controllable controller convene convenience",
  "convenient convention conventional converge convergence conversation conversational converse",
  "conversion convert converter convertible convex convey convince convoluted convolution convoy cook",
  "cookbook cooky cool cooldown cooperate cope copier copilot copper copy copycat copyright coral cord",
  "core corn corner corollary coroutine corp corpora corporate corporation corpus correct correctable",
  "correction corrective correctness correlatable correlate correlation correspond correspondence",
  "corroborate corroboration corrupt corruption cors cosine cosmetic cosmos cost costless costume cough",
  "could count countable counter counterclockwise counterfeit counterpart country county couple couplet",
  "coupon courier course court courtesy cousin covenant cover coverage coveralls covert coxcomb cpu",
  "crack crackle craft cramped cramping cranked crash crate crawl crawler crazy cream creat creatable",
  "create creation creative creator credential credibility credible credit creep crew crimson crisp",
  "criss criteria criterion critic critical criticality critique cron cronjob crop crore cross crowd",
  "crucial crude crumpet crush crux cry cryptographic cryptography crystal csrf css csv cube cubic cue",
  "cuffer cull culprit cumulative cup curate curation curbing cure curiosity curious curl currency",
  "current curry cursive cursor curvature curve custody custom customer cut cute cutoff cutout cutover",
  "cwd cyan cycle cycler cyclic cyclical cylinder daemon dagger daisy dale damage dampen dance dancer",
  "danger dangerous dangle dare dark darken dart dash dashboard data datable date datum dawn day",
  "daybreak daylight days daytime db deactivate deactivation dead deaden deadline deadlock deafening",
  "deal deallocate dealt dean dear death debate debit debounce debris debt debugger decade decay",
  "decelerate december decent deceptive decibel decidable decide decider decimal decision decisive deck",
  "declarable declaration declarative declare declarer decline decode decompose decomposition",
  "decompress decompression decorate decoration decorative decorator decoy decrease decrement dedicate",
  "deduce dedupe deduplicate deduplication deem deep deepen deeper default defeat defect defective",
  "defence defend defender defense defensible defensive defensiveness defer deferrable deferral",
  "deficiency deficit define definer definite definition definitive deflate defunct defuse degenerate",
  "degradable degradation degrade degree dehydrate delay delegate delegation delete deletion deliberate",
  "delicate delimit delimiter deliver deliverable deliverer delivery delta demand demoid demonstrable",
  "demonstrably demonstrate demonstration demos demote demotion deniable denial denominate denominator",
  "denote dense density deny denylist depart departure depend dependable dependence dependency",
  "dependent deploy deployment depot deprecate deprecation depreciate deprovision deps depth dequeue derby",
  "deregister derivable derivation derivative derive derogatory descend descendant descendent descent",
  "describable describe description descriptive deserialization deserialize deserve design designate",
  "designation designer desirable desire desk despite destination destiny destroy destroyable",
  "destruction destructive destructor desugar detach detachable detachment detail detect detectable",
  "detection detector determination determine determiner determinism deterministic detour detune dev",
  "develop developer development deviate deviation device devote diacritic diagnosable diagnose",
  "diagnosis diagnostic diagonal diagram dial dialect dialogue diameter diamond diarize dice dictate",
  "dictation dictionary did didnt die diff differ difference different differential differentiate",
  "differentiation difficult difficulty dig digest digit digital digraph dilemma diligence dilute dim",
  "dimension dimensional dimensionless dimmer dimmest dimness dip direct direction directional",
  "directive directory dirt dirtiness dirty disability disable disablement disadvantage disagree",
  "disagreement disallow disappear disappearance disappointment disapprove disarm disassemble",
  "disassociate disaster disc discard discardable discharge discipline disclaim disclaimer disclose",
  "disclosure disconnect disconnection discontinue discontinuous discord discordant discount discourage",
  "discourse discover discoverability discoverable discoverer discovery discrepancy discrete discretion",
  "discriminant discriminate discrimination discriminator discriminatory discuss discussion disguise",
  "dishonest disjoint disjunct disjunction disk dislike dismantle dismiss dismissable dismissal",
  "dismissible disobey dispatch dispatcher displace displaceable displacement display displayable",
  "disposability disposable disposal dispose disposer disposition disproportionate disprove disproven",
  "dispute disqualify disregard disrupt disruption disruptive dissent dissenter dissolve distance",
  "distant distill distillation distinct distinction distinctive distinctiveness distinctness",
  "distinguish distinguishable distort distorter distortion distract distributable distribute",
  "distribution distributive district distrust disturb dither ditto dive diverge divergence divergent",
  "diversity divert divide dividend divider divisible division divisor dns do doc dock docker docket",
  "docstring doctor doctrine document documentation dodge doe doer does doesnt dog dogmatic dogs dollar",
  "dolor dom domain dominant dominate donate donation done dont doom door doorway dormant dose dossier",
  "dot dotenv double doubly doubt doubtful down downgrade downloader downside downstairs downstream",
  "downtime downvote downward dozen draft drag draggable dragonfly drain drainable dramatically",
  "drastically draw drawable drawback drawer drawn dream dress drew drift drill drink drivable drive",
  "driven driver driverless drone drop dropdown drove drown dry dryrun dual duck due duke duly dumb",
  "dummy dump dunder dune dupable dupe duplex duplicable duplicate duplication duplicative durability",
  "durable durably duration during dusk dust dutch dutifully duty dwarf dying dynamic dynamo each",
  "eager eagerness ear earl earlier earn earth ease easier easiest east eastern easy eat eaten eats",
  "ecdsa echo eclipse economic economy ecosystem eddy edge edit editable edition editor editorial",
  "editorialize education effect effectful effective effectiveness efficacy efficiency efficient effort",
  "effortful egg egregious egress egret eight eighteen eighteenth eighth eighty either elaborate",
  "elaboration elapse elastic elasticin elect election electrical electron electronic electrostatic",
  "elegance elegant element elephant elevate elevation eleven eleventh elicit elicitation elide",
  "eligibility eligible eliminate elimination elision elixir ellipse ellipsis ellipsoid elliptic",
  "elliptical else elsewhere elvish embarrass embed embellishment ember emblem emerge emergency",
  "emergent emission emit emitter emoji emotion empathy emphasis emphasize emphatic empirical employ",
  "employee employment emptier emptiness empty emulate emulation emulator enable enablement encapsulate",
  "encapsulation enclose enclosure encode encompass encounter encourage encouragingly encrypt",
  "encryption end endanger endless endorse endpoint endurance enduring energy enfile enforce",
  "enforceable enforcement engage engine engineer enhance enhancement enhancer enjoy enlarge enormous",
  "enough enqueue enrich enrichment enrol enroll enrollment enrolment ensemble ensue ensure entangled",
  "enter enterprise entire entirety entitle entitlement entity entrant entropy entry enumerable",
  "enumerate enumeration enumerator env envelop envelope environ environment environmental envoy eof",
  "ephemeral epic episode epoch epsilon equal equality equalizer equate equation equidistant equip",
  "equivalence equivalent era erasable erase eraser erasure erode err erroneous error escalade escalate",
  "escapable escape escapee escaper especially essay essence essential establish establishment estate",
  "estimate estimation estimator eternally ether ethic etiquette evade evaluate evaluation evaporate",
  "evasive eve even event eventual ever every everybody everyday everyone everything everywhere evict",
  "eviction evidence evident evidential evil evolution evolvable evolve exact exactness exam examine",
  "example exceed excel excellent except exception exceptional excerpt excess excessive exchange",
  "exciting exclamation exclude exclusion exclusive exclusivity excuse executable execute execution",
  "executive executor exemplar exemplary exempt exemption exercisable exercise exert exfiltration",
  "exhaust exhaustion exhaustive exhaustiveness exhibit exist existence existent existential exit",
  "exotic expand expander expansion expect expectation expedite expense expensive experience experiment",
  "experimental experimentation expert expiration expire expiry explain explainable explainer",
  "explanation explanatory explicable explicit explode exploit exploration exploratory explore explorer",
  "explosive exponent exponential exponentiation export exportable exporter expose exposure express",
  "expressibility expressible expression expressive expressiveness extant extend extensibility",
  "extensible extension extensive extent exterior extern external extra extract extractable extraction",
  "extractor extraneous extraordinary extrapolate extrapolation extreme eye eyeball eyebrow fable",
  "fabricate fabrication facade face facet facial facilitate facility fact factor factory factual fade",
  "fail failover failure faint fainter fair fairness faith faithful fake faker falcon fall fallback",
  "fallen fallible false falsifiable falsify familiar familiarize family famously fan fancy fantasy far",
  "fare farm farther fashion fast faster fastidious fastidiousness fat fatal fate father fatter fault",
  "faulty favor favorite feared feasibility feasible feat feature february fed federate federation fee",
  "feed feedback feeder feel fell felt fence fennel fern fest fetch fetcher few fiber fiction fictional",
  "fictitious fiddling fidelity field fifo fifteen fifteenth fifth fifty fig fight figure file filelike",
  "filemaker filename filepath filer fill filler film filter filterable fin final finalist finality",
  "finalize financial finch find findable finder fine finer finger fingerprint finish finisher finite",
  "finland fire firebird firebrick firewall firework firm first fish fisher fit fitness five fix",
  "fixable fixer fixture flag flagless flagon flagrant flagship flak flake flakiness flaky flank flap",
  "flare flash flat flatiron flatten flatter flavor flavour flaw fleet flesh flex flexibility flexible",
  "flick flicker flight fling flint flip float flock flood floor flop flourish flow fluent fluid flush",
  "flux fly focal focus focusable fogus fold foldable folder folk follow followable follower font foo",
  "food fool foot footer footnote footprint for forbade forbid forbidden force forcefully forcibly fore",
  "forecast foreclose foreground foreign foreman forensic foresee forest forever forfeits forge",
  "forgeable forgery forget forgetful forgivable forgive forgiveness forgot forgotten fork forkable",
  "form formal formality formalization formalize formant format formatter former formidable formin",
  "formless formula formulae formulation forth forthcoming fortnight fortunately forty forum forward",
  "forwarder fossil foster fought found foundation foundational foundry four fourteen fourteenth fourth",
  "fox fraction fractional fragile fragility fragment fragmentation frame frameless framework franco",
  "frank free freedman freedom freehand freeze freezer frequency frequent fresh freshen fresher",
  "freshness friction friday friend from front frontend frontier frost froze frozen fruit frustrate",
  "frustration fs fulfill fulfillment full fuller fullness fullstack fully fun function functional",
  "functionality fund fundamental funnel furnished furniture further furthermore furthest fury fuse",
  "fusion fussiness futile future fuzz fuzziness fuzzy gadget gage gain galaxy gallery gamble game",
  "gamma gamut gap garbage garble gardener gas gate gatekeeper gateway gather gatherer gauge gauss gave",
  "gc gcp gdpr gear gecko gem gemma gen gender gene general generalization generalize generate",
  "generation generative generator generic generosity generous genesis gentle genuine geode geographic",
  "geographical geography geometric geometry german gesture get getter gherkin ghost giant gif gift",
  "ginger girl gist git give given glacier glad glance glass glean glen glide glimmer glint glob global",
  "globe gloss glossary glow glue glyph gnarly gnome gnu go goal goback goes going gold golden",
  "goldenrod golf gone good gorilla got govern governance government governor gpg gpu grab grace",
  "graceful grad grade grader gradient gradual graduated graduation graft grain grammar grammatical",
  "grand grandchild grandfather grandparent granite grant grantable granular granularity graph graphic",
  "graphical graphite graphql grass grateful gratuitous grave gravel gravity gray great greater greedy",
  "green greenkeeper greet gremlin grew grey grid grievance grill grip gripless grocery groomer groovy",
  "gross ground groundwork group grouper grove grow growable grown growth grpc grunt guarantee guard",
  "guardian guardrail guess guessable guesswork guest guidance guide guideline guild gulp gum gun guru",
  "gutter guy gym gyroscope habit hachure hack had hair hairline half halfway hall hallucinate halo",
  "halt halve hammer hand handbook handcraft handful handle handleless handler handmade handoff handset",
  "handshake handy hanging hangout happen happy haptic harass harassment harbor hard harden harder",
  "hardware harm harmful harmless harmlessness harmonious harmonize harmony harness harvest harvester",
  "has hasan hash hasher haste hat hatch hate haunted have haven havent hawser haystack hazard hazel he",
  "head header headless headline headphone headroom headset heal healer health healthcheck healthy heap",
  "hear heart heartbeat heat heather heavier heavy heavyweight heck hedge heel height hello help helper",
  "helpful hemisphere hence henry her herd here hereby hermetic hero heron hers herself hertz hesitant",
  "hesitate hesitation heuristic hex hey hibernate hibernation hiccup hid hidden hide hierarchical",
  "hierarchy high higher highest highlight highway hijack him himself hinder hing hinge hint hip his",
  "hiss histogram historic historical history hit hittable hive hmac hobby hoist hold holdable holdall",
  "holder holdout hole holiday hollow home homeless homer homework homeworker homogeneous honest",
  "honesty honey honeydew honor honorific hood hook hookless hoop hop hope hopeful hopelessly horizon",
  "horizontal horsepower hospitality host hostage hostile hostless hostname hot hotel hotfix hour",
  "hourglass house housekeeping hover how however hsm html http hub hue hug huge hull human humanize hunch",
  "hundred hundredfold hundredth hung hunk hunt hurry hurt hush husk hybrid hydrate hydration hydrogen",
  "hygiene hyper hyperbolic hyphen hyphenate hypochondria hypotheses hypothesis hypothesize",
  "hypothetical hysteresis i iam ice iced icon iconography id idea ideal idempotent identical",
  "identifiable identification identifier identify identity ideograph ideographic idiom idiomatic idle",
  "idleness ids if ignorable ignorance ignore ill illegal illustrate illustration illustrative image",
  "imagery imaginary imagine imbalance imbue imitate imitation immature immediacy immediate imminent",
  "immortal immune immutability immutable immutably impact impatience impending imperative imperfect",
  "impersonate impersonation implausibility implausible implausibly implement implementation",
  "implication implicit imply import importable importance important importer importless impose",
  "impossible impostor impractical imprecise imprecision improper improve improvement improvise impulse",
  "impure impute in inability inaccessible inaccuracy inaccurate inactive inactivity inadequate",
  "inadvertently inapplicable inappropriate inboard inbound incapable incapacity incarnation inch",
  "incidence incident incidental include inclusion inclusive incognito incoherence incoherent incoming",
  "incomparable incompatibility incompatible incompatibly incomplete incompleteness inconclusive",
  "inconsistency inconsistent inconvenience incorporate incorrect increase incredibly increment",
  "incremental incubate incubation incumbent incur indeed indefinite indent indentation independence",
  "independent indeterminate index indexer indicate indication indicator indices indigo indirect",
  "indirection indiscriminate indistinguishable individual individualization indivisible induce",
  "industry ineffective inefficient ineligibility ineligible inequality inert inertness inevitably",
  "inexact inexpensive inexpressible infeasible infer inferable inference inferential infield infinite",
  "infinity infix inflate inflation inflict influence inform information informational informative",
  "infra infrastructure infrequent infringe infringement ingest ingestion ingress inherent inherit",
  "inheritable inheritance inheritor inhibit inhibition inhibitor initial initialize initiate",
  "initiative initiator inject injectable injection injector ink inks inlet inner innermost innocent",
  "innocuous inone input inrun insane inscrutable insection insecure insensitive inseparable insert",
  "insertable insertion inset inside insider insight insignificant insist insistence inspect",
  "inspectable inspection inspector insphere inspiration inspirational inspired instability install",
  "installation installer instance instant instantaneous instantiate instead instinct institution",
  "instruct instruction instructive instrument instrumentation insufficient insult insurance intact",
  "intake integer integral integrate integration integrator integrity intelligently intelligible intend",
  "intensity intensive intent intention intentional inter interact interaction interactive",
  "interactivity intercept interception interceptor interchange interchangeable interchangeably",
  "interest interface interfere interference interim interior interleave interlude intermediary",
  "intermediate intermittent intern internal internalize international internationalization",
  "internationalize interpolable interpolate interpolation interpolator interpret interpretable",
  "interpretation interpreter interrogate interrupt interruptible interruption intersect intersection",
  "intersystem interval intervene intervention interview into intrinsic introduce introducer",
  "introduction introductory introspect introspection intruder intrusion intuitive invalid invalidate",
  "invalidation invariant invasive invent invention inventory inverse inversion invert investigate",
  "investigation investment invisibility invisible invisibly invitation invite invocable invocation",
  "invoice invoke invoker involuntary involve involvement inward inwork io ip ipc ips irate iris",
  "irreducible irreducibly irregular irrelevant irreplaceable irrespective irreversibility irreversible",
  "irreversibly is island isle islet isolate isolation isomorphic issuance issue issuer it italics item",
  "itemize iterable iterate iteration iterative its itself ivory ivy jack jade jaeger jail jam janitor",
  "jank janky january jar jargon jarrah jasmine javascript jaw jenkin jet jimmy jinja jitter job jog",
  "johannes join joinable joiner joint joke jolly jordan joule journal journey joy jpg js jsdoc json",
  "jsonl judge judgeable judgment july jumble jump jumpable junction june juniper junk jurisdiction",
  "just justification justify jwk jwks jwt kafka kanban karma kebab keen keep keepable keepalive keeper",
  "kept kerberos kern kernel kestrel key keyboard keychain keyframe keyless keynote khaki kick kickback",
  "kicker kid kill killable killer kilo kin kind kindness kinesis king kingdom kiosk kit kitchen kitten",
  "kitty kms knee knew knife knob knock know knowable knowledge known koala kubernetes lab label labour",
  "lack ladder lag lagoon laid lambda land landmark landscape lane language lantern lap lapse large",
  "larger lark lasso last latch late latency lateness latent later latest latex latitude latter lattice",
  "laugh launch launcher launder laurel lavender law laxity laxness lay layer layery layout laziness",
  "lazy ldap lead leader leaderless leadership leaf leak leakage leaky lean leaner leap leapfrog learn",
  "learnable learner learnt leasable lease least leave led lede ledger left leftmost leftover leg",
  "legacy legal legality legend legibility legible legibly legislate legitimate leisure lend length",
  "lengthen lengthy lenience leniency lenient lens lent less lessee lesser lessness lesson lest let",
  "lete letter letterspace level lever leverage levy lexer lexical lexicographic lexicon liability",
  "liable liar librarian library license lid lie lied life lifetime lifo lift ligature light lighten",
  "lighter lightness lightning lightweight like likelihood likewise lily limbo lime limit limitation",
  "limiter limp linden line lineage linear linen liner linework linger linguist link linkable linkage",
  "linker linotype lint linter lip liquid lisp list listable listen listener lister lit lite literal",
  "lithium litigate litter little live livelock liveness llama llm load loadbalancer loader lobby local",
  "locale localhost locality localization localize locate location locator lock lockfile lockout locus",
  "log logarithm logarithmic logger logic logical login logistic logo lone long longer longhand",
  "longitude look lookup loop loopback looper loophole loose loosen looseness looser lope lose loser",
  "loss lossless lost lot lots lotus loud loudness love low lower loyalty lru lsp luck lucky luminance",
  "luminosity lump lunar lunch lynx mac machin machine machinery maco macro mad made maestro",
  "magenta magic magical magnetometer magnification magnitude magnum magpie mail mailbox main maint",
  "maintain maintainable maintainer maintenance major majority make malformation malformed malice",
  "malicious mammoth man manage management manager mandate mandatory mangle mango manifest",
  "manifestation manipulate manipulation manner mantissa mantle manual manufacture manufacturer many",
  "map maple mapper marble march margin marginal mark markdown marker market markup marlin maroon",
  "marquee marshal martin marvel mascot mask mason masonry masquerade mass massively master mat match",
  "matchable matcher mate material materiality materialization materialize materializer math",
  "mathematical mathematics matrices matrix matter maturation mature maverick max maxima maximal",
  "maximize maximum may maybe mcp me mean meaningful meaningless meant meanwhile measurable",
  "measurably measure measurement measurer mechanic mechanical mechanism medallion media medial median",
  "mediate mediation medical medium meet melody member memberless membership memo memory men mend",
  "mental mention mentor menu merchant mercury mere merge merger meridian merit mermaid merry mesh",
  "meson mess message messy met meta metadata metal metaphor meteor meter method methodology metric mfa",
  "micro microphone microsecond microservice mid middle middleware midnight midway might migrate",
  "migration migrator mild milder mile milestone milk miller million millisecond mime mimic min mind",
  "mindful mine miner miniature minification minifier minify minimal minimization minimize minimizer",
  "minimum minor minority mint minter minus minute mirror mirth misaddress misalignment misassign",
  "misattribute misattribution misbehave miscellaneous mischief misclassification misclassify",
  "misconduct misconfiguration miscount misdescribe misdirect misdirection misfile misfire misfit",
  "mishandle misidentify misinterpret misjudge mislabel mislead misled mismatch misplace misread",
  "misreader misreport misrepresent misrepresentation miss mission misspell misstate mistakable mistake",
  "mistaken mistook mistral mistranslate misunderstood misuse miter mitigate mitigation mitre mix mixer",
  "mixture ml mnemonic mobile moccasin mocha mock mod modal modality mode model modeless moderate",
  "moderation modern modernize modest modifiable modification modifier modify modular module modulo",
  "modulus mole mom moment momentary monaural monday monetary money monitor monkey mono monochrome",
  "monopolize monorepo monotone monotonic monotonous month mood moon moot mop moral more morning morph",
  "morris mosaic moss most mother motif motion motivate motivation mount mountable mountain mourner",
  "mouse mouth mouthful movable move movement mover movie ms mtls much mud mug multidimensional",
  "multigraph multiline multimodal multiple multiplex multiplication multiplicative multiplicity",
  "multiplier multiply multitenant multitude mumps munge murphy muscle muse music must mustnt",
  "mutability mutable mutant mutate mutation mute mutex mutual mux my myself mysterious mystery myth",
  "mythos nack nagging naive name nameable nameless namer namesake namespace nanoid nap napper narrate",
  "narration narrative narrator narrow narrower narrowness nasty national nationality native natural",
  "nature navbar navigable navigate navigation navigational navigator navy ndjson near nearby nearest",
  "necessary necessity nectar need needle needless negate negation negative negligence negligible",
  "negotiable negotiate negotiation negotiator neighbor neighborhood neither neon ness nest net nettle",
  "network neural neutral neutralize never nevertheless new newcomer newer newness news newsletter next",
  "nibble nice nicety niche nick nickel nickname night nightingale nil nimbus nine nineteen nineteenth",
  "ninety ninth nip nitro no noble nobody nod node noise noisy nominal nominate non nonblank",
  "nonblocking noncanonical noncapture nonce nonconflicting nonconsecutive noncontent noncontiguous",
  "nondeterministic none nonempty nonessential nonetheless nonexistent nonfinite nonfunctional nonhuman",
  "noninteractive nonmember nonnull nonoptional nonportable nonpositive nonrational nonreader",
  "nonrecoverable nonrepudiation nonselected nonsense nonsensical nonsensitive nonstandard nonvisual",
  "nonzero noon noop nope nor norm normal normalization normalize normalizer normative north northern",
  "not notable notably notarize notation notch note notebook nother nothing notice noticeable",
  "notification notifier notify notion notional notour notwithstanding noun nova novel november now",
  "nowadays nowhere npm npx nth nucleus nudge nudger nuisance nuke null nullable nullify nullity number",
  "numeral numerator numerical numerous nunlike nut nutshell oak oar oat oauth obedience obey",
  "obfuscation object objection objective obligate obligation oblige oblique obliterate obnoxious",
  "obscure observability observable observably observation observational observe observer obsolete",
  "obstacle obstruct obstruction obtain obtainable obviate obvious occasion occasional occlusion",
  "occupancy occupant occupy occur occurrence octave octet october odd oddity odds of off offboarding",
  "offend offender offensive offer offerable office official offline offset oft often oidc oil ok old",
  "older olive omission omit omittable on onboarding once one ongoing online only onset onto onwaiting",
  "onward onyx opacity opal opaque opcode open openable openapi openband opener openid openness",
  "openwork opera operability operable operand operate operation operational operative operator opinion",
  "opinionated opportunistic opportunity opposed opposing opposit opposite opt optical optimal optimism",
  "optimist optimistic optimization optimize optimum option optional optionality opus or oracle orang",
  "orange oranger orbit orchestrate orchestration orchestrator orchid order orderable ordinal ordinary",
  "ordinate org organic organization organizational organize orient orientation origin original",
  "originate originator orm ornament orphan orthogonal os oscillate oscillation oscillator osprey other",
  "otherwise otp otter ought our ours ourselves out outage outbound outbox outcome outdated outedge",
  "outer outermost outflow outgoing outgrow outlast outlier outline outlive outlook outnumber outpace",
  "output outrank outright outrun outscore outset outside outsider outstanding outstay outvote outwait",
  "outward outweigh over overall overcap overcapacity overclaim overconfident overcorrect overcount",
  "overdue overeager overestimate overflow overhang overhaul overhead overlaid overlap overlay overline",
  "overload overlong overlook overnight overpressure overreach override overrule overrun oversee",
  "overshoot overshot oversight oversize overspend overstate overstatement oversubscribe overtake",
  "overturn overview overwhelming overwrite owe owl own owner ownerless ownership oxlint ozone pace",
  "pacific pack package packet pad page pager paginate pagination pain paint paintable paintedness",
  "painter pair pairwise pal palette palm pan pancake pane panel paneless panelist pannel panner paper",
  "papyrus paragraph parakeet parallel parallelism parallelization parallelize param parameter paranoia",
  "paraphrase paren parent parentage parentheses parenthesis parenthesize parenthetical parentless",
  "parer parity park parkway parquet parsable parse parser part partial partialize participant",
  "participate participation particle particular partition partner party pass passable passage passive",
  "passkey passphrase passport password past paste pasteboard pat patch patent path pathless pathname",
  "pathological pathway patience patient patronizing patter pattern patternlike pause pay payer payload",
  "payment payoff payout payroll pdf peak pear pearl peculiar peculiarity pedantic pedantry",
  "pedro peek peel peer peg pelican pen penalize penalty pencil pending penner penny pentagonal",
  "pentagram penultimate people pepper per perceivable perceive percent percentage percentile",
  "perception perceptual perf perfect perform performance performant perhaps peril perimeter period periodic",
  "permanence permanent permissible permission permissive permissiveness permit permutation permute",
  "perpendicular perpetual perpetuate perplexity persist persistence persistent persister person",
  "persona personal personality personalization personalize perspective pertain perturb pervasive",
  "pessimistic pester pet peter petite phantom phase phasemeter philosophy phoenix phon phone phonetic",
  "phony phosphor photo photograph photographic phrase phyllotaxis physical physics pi pick pickable",
  "picker pickle pickup picky picture pid pie piece piecemeal piecewise pied pierce pig pigeon pii",
  "pikey pile pill pillbox pilot pin pinch pine pineapple ping pink pip pipe pipeline piper pirate pit",
  "pitch pitfall pizza place placeable placeholder placement plain plainer plaintext plaintile plan",
  "planar plane planet planform planner plant plate platform plausible plausibly play playable playback",
  "playbook player playground playlist playwright pleasantry please pledge plenty plot plug pluggable",
  "plugin plum plumb plural plurality pluralization plus png pocket pod podcast poetry point pointable",
  "pointer pointless poison poisonous poke polar pole police policy polish polite politeness political",
  "poll pollable poller pollute pollution poly polyfill polygon polylith polynomial pond pong pony pool",
  "poolroot poor poorer pop popover poppy popular populate population porcelain port portability",
  "portable portal porter portion portrait portray pose position positional positive possession",
  "possessive possibility possible possibly post postable postal postdate poster postfix postflight",
  "postgres postgresql postmortem postpone postscript posture pot potato potential pound pow power",
  "powerful pr practic practical practice pragmatic pre preact preaction preamble preapproval",
  "preapprove precede precedence precedent precheck precious precise precision precommand precommit",
  "precompile precondition predate predecessor predefine predetermine predicate predict predictable",
  "predictably prediction predictor preexist preface prefer preferable preferably preference prefilter",
  "prefix preflight preinstall prelabel prelaunch preliminary prelude premature premise premium",
  "premultiply preopen preorder prep preparation preparatory prepare preparer preposition prepublish",
  "prerelease prerequisite prescribe prescriptive preselect presence present presentation",
  "presentational presenter preservation preserve preset presign press pressable presser pressure",
  "presumably presume pretend pretest pretry prettify pretty prevent prevention preview previous price",
  "priceable priceless prim primary prime primer primitive prince principal principle print printable",
  "printer prior priority prism pristine privacy private privilege pro prob probabilistic probability",
  "probably probe problem problematic procedural procedure proceed process processor procurement prod",
  "produce producer producible product productid production productivity prof profanity professional",
  "profile profiler profit program programmatic programmer progress progression progressive prohibit",
  "prohibition project projectable projection projector prominence prominent promisable promise",
  "promisor promotable promote promotion promotional prompt prompter prone pronoun pronounce proof",
  "proofread prop propagate propagation propagator propene proper property proportion proportional",
  "proportionate proposal propose proposer proprietary prose prospective protect protection protective",
  "proto protobuf protocol proton prototypal prototype prototypically proudly provable provably prove",
  "proven provenance prover provide provider province provision provisional provisioner provoke prow",
  "proximity proxy prs prunable prune pruner pseudo pseudonym pseudonymize pseudonymous pty pub public",
  "publication publish publishable publisher pull pulse pump punch punct punctuate punctuation",
  "punctuator punish punt puppet puppeteer purchase purchaser pure purge purify purity purple purport",
  "purpose purposefully pursue push put putt puzzle python qa quad quadrant quadratic quadrilateral",
  "quadruple qualification qualifier qualify qualitative quality quantifier quantify quantitative",
  "quantity quantization quantize quantum quarantine quarter quartile quartz queen query question",
  "questionnaire queue quick quiesce quiescence quiescent quiet quieten quieter quill quirk quit quite",
  "quiz quorum quota quotable quotation quote quotient rabbit race racer rack racy radar radial radian",
  "radically radii radio radius radix rag raid rail rain rainbow rainy rais raisable raise raiser ram",
  "rambling ramp ran ranch random randomize randomness rang range rank ranker rapid rare rarity raster",
  "ratchet rate ratelimit rather ratify ratio ration rational rationale raven raw ray rbac reach",
  "reachable reacquire reacquisition react reaction reactivate reactivation reactive reactor read",
  "readability readable readd readdress reader readiness readonly readopt readoption ready reaffirm",
  "reaffirmation reaggregate real realism realistic reality realization realize reallocate realm",
  "realtime reanchor reannounce reannouncement reap reaper reappear reappearance reapplication reapply",
  "rearm rearrange rearrangement reask reason reasonable reasonably reassemble reassert reassess",
  "reassign reassignment reassurance reassuring reattach reattachment reattribute reauthorization",
  "reauthorize rebase rebill rebind rebound rebrand rebroadcast rebudget rebuild rebuilder rebuilt",
  "rebundle rebuttal recalculate recall recallable recap recapture recase recast recede receipt receive",
  "receiver recency recent recenter recentre reception recession recharge recheck recipe recipient",
  "reciprocal reckon reclaim reclaimable reclaimer reclamation reclassify recognition recognizable",
  "recognize recognizer recollection recolor recommend recommendation recompact recompile recomplete",
  "recompose recomposition recomputation recompute recon reconcilable reconcile reconciler",
  "reconciliation reconfirm reconnect reconnection reconsider reconsideration reconstitute reconstruct",
  "reconstruction record recordable recorder recordless recount recourse recover recoverability",
  "recoverable recovery recreate recreation rect rectangle rectangular recur recurrence recurse",
  "recursion recursive recut recycle red redact redaction redactor reddish redeclare redeem redefine",
  "redefinition redeliver redelivery redemption redeploy redesign redirect redirection redis rediscover",
  "rediscovery redispatch redistribute redistribution redo redone redraft redraw reduce reducer",
  "reduction redundancy redundant redux reed reenable ref refer reference referent referential referral",
  "referrer refetch refill refine refinement refiner refit reflect reflection reflective reflector",
  "reflex reflexive reflog reflow refocus refold refont reformat reformed refractor refrain reframe",
  "refresh refresher refund refusable refusal refuse refutable refutation refute reg regain regard",
  "regardless regenerate regeneration regex regime region regional regionalization register registrar",
  "registration registry regrant regress regression regressive regroup regrow regular rehash reheat",
  "rehydrate rehydration reimport reindex reinforce reinforcement reinsert reinspect reinstall",
  "reinstallation reinstate reinstatement reinterpret reinterpretation reintroduce reintroduction",
  "reinvent reinvite reissue reject rejection rejoin relabel relate relation relational relationship",
  "relative relaunch relax relaxation relay relearn releasable release releaser relevance relevant",
  "reliability reliable reliably reliance relief relieved relight religion relink relinquish relitigate",
  "reload relocatable relocate relocation rely remade remain remainder remap remark rematerialize",
  "remeasure remediable remediation remedy remember remind reminder remint remit remnant remote remount",
  "removable removal remove remover rename render renderable renderer rendition renegotiation renew",
  "renewable renewal renormalize renovate rental rented renumber reobserve reoffer reopen reorder",
  "reorganization reorganize rep repack repaint repair repairable repeal repeat repeatability",
  "repeatable repel repetition repetitive rephrase repin replace replaceability replaceable replacement",
  "replacer replan replay replica replicate replication repo repoint repopulate report reportable reporter",
  "repose reposition repositor repository repost represent representable representation representative",
  "reprice reprieve reprint reprocess reproduce reproducer reproducibility reproducible reproduction",
  "republication republish repulsion repurpose reputation request requester requeue requirable require",
  "requirement reraise reread reregister reroute rerun resample rescan reschedule rescore rescript",
  "rescue reseal research researcher reseed reselect reselection resemblance resemble resend resent",
  "reservation reserve reserver reset resettable reshape reshuffle reside residency resident",
  "residential residual residue resign resilience resiliency resilient resist resistance resistant",
  "resizable resize resizer resolution resolvable resolve resolver resort resource respace respect",
  "respectful respective respell respond responder response responsibility responsible responsive",
  "responsiveness rest restack restamp restart restate restatement restorable restoration restore",
  "restrained restraint restrict restriction restrictive restrictiveness restyle resubmission resubmit",
  "resubscribe resubscription result resultant resumable resume resumption resurface resurrect",
  "resurrection resync retain retainable retake retelling retention retest rethrow retime retina retire",
  "retirement retool retract retraction retransmit retreat retrievable retrieval retrieve retro",
  "retroaction retroactive retroform retrospect retrospective retry retryable retune return retype",
  "reunite reuse rev revalidate revalidation revamp reveal revenue reverb reverification reverify",
  "revers reversal reverse reversibility reversible reversibly revert revertible review reviewability",
  "reviewable reviewer revisable revise reviser revision revisit revivable revival revive reviver",
  "revocable revocation revoke revolution reward rewind rewire reword rework rewound rewrap rewrite",
  "rhino rhomboid rhombus rhyme rhythm rib ribbon rich richer rid ridden ride riff rig right rightmost",
  "rightward rigid rigidity rigor rim ring rip ripple rise risen rishi risk risky rival rivalry river",
  "road roaming rob robin robot robust robustness rock rocket rockwood rod rode rogue role roll",
  "rollback rollforward rollout rook room roomy root rope rose roster rot rotate rotation rotor rough",
  "rougher roughness round rounder roundup rout route router routine rove row rowan rowlock rpc rsa rub",
  "rubber rubric ruby rudimentary rug ruin rule ruleless ruler rumble run runaway runbook rung runnable",
  "runner runround runway rush rust rusty rutherford sable sabotage sacrifice sacrificial sad safari",
  "safe safeguard safelist safer safety saffron saga sage said sail sake salary sale salmon salt",
  "salvage same sameness saml sample sampler sanction sandbox sanders sandwich sandy sane sang",
  "sanitation sanitize sanitizer sanity sapphire sass sat satellite satisfaction satisfiable satisfy",
  "saturate saturation saturday sauce saute save savepoint saver saw say sayable scaffold scala",
  "scalable scalar scale scan scannable scanner scar scarce scatter scavenge scenario scene schedule",
  "scheduler schema schematic scheme school schoolbook science scientific scientist scim scissor scold",
  "scope score scoreboard scout scrap scrape scratch screen screeny screwdriver scribble scrim script",
  "scroll scrollable scrollbar scrolly scrub scrubber scrypt sculptor sdk sea seal seam seamless search",
  "searchable searcher season seat sec second secondary secrecy secret section sector secure security",
  "see seed seeder seek seem seemingly seen segment segmentation segregation seize select selectable",
  "selection selective selector self sell semantic semaphore semi semiannual semicolon semitone",
  "semitransparent semver send sendable sender sense sensible sensibly sensitive sensitivity sensor",
  "sent sentence sentinel sentry separable separate separation separator sepia september sequel",
  "sequence sequencer sequential serial serialization serialize serializer series serif serious",
  "servable serve server serverless service serviceable session set setdown setover settable setter",
  "settle settleable settledness settlement settler setup seven sevenfold seventeen seventeenth seventh",
  "seventy sever several severe severity sew sexual sexualize sha shade shader shadow shakable shake",
  "shakeable shall shallow sham shanker shant shap shape shaper sharable shard share shareable sharp",
  "sharpen sharper sharpness shaved she shebang shed sheep sheer sheet shelf shell shelve shepherd",
  "shield shift shifty shim shimmer ship shipment shippable shook shoot shop short shortage shortcoming",
  "shorten shortener shorter shortfall shorthand shorthead shot should shoulder shouldnt shout shove",
  "show showable showboard showcase shown shrank shredding shrink shrinkable shrinkage shrug shrunk",
  "shrunken shuffle shuffler shut shutdown shutter shy sibling sick side sidebar sidecar sideways",
  "sienna sierra sieve sight sigil sigma sign signable signal signature signer significance significant",
  "signifier signify signin signout signpost signup silence silent silhouette silicon silly silo silver",
  "similar similarity simple simpler simplex simplicity simplification simplify simplistic simply",
  "simulate simulation simulator simultaneous since sine single singleton singular sink sinusoidal sip",
  "sir sister sit site sitter situation situational six sixfold sixteen sixteenth sixth sixty size",
  "skeleton sketch skew skewy ski skill skin skip skippable sky sla slab slack slam slash slat slate",
  "sleep sleeper slept slice slicer slid slide slider slight slim slip sliver slo slop slope sloppiness",
  "sloppy slot slow slowdown slower slug sluggishness slurp sly small smaller smallness smart smith",
  "smithy smoke smooth smoother smudge smuggle snake snap snappy snapshot snatched sneaky sniff sniffer",
  "snip snippet snooze snoozer snow so soak soap social sock socket soft soften software solar sold",
  "sole solicitation soliciting solid solution solve some somebody someday somehow someone something",
  "sometime somewhat somewhere sonnet sonny soon sooner sophisticated sorry sort sortable sought sound",
  "source sourceless sourcemap south southeast southern spa space spacer spam span spann spanner spar",
  "spare spark sparse spatial spatialization spatialize spawn spawner speak speaker spec special",
  "specialist specialization specialize specialty species specific specification specificity specifier",
  "specify specimen spectral speculation speculative sped speech speechless speed spell spellable spelt",
  "spend spendable spender spent spew sphere spherical spike spill spin spine spinner spirit spite",
  "splash splat splice spline split splitter spoil spoke spoken sponge sponsor sponsorship spoof spool",
  "spot spotlight sprang sprawl spray spread spring sprinkled sprint sprite spun spurious spy sql",
  "sqlite squad square squash squatter squatting squeeze squiggle squinting squirrel sse ssh ssl sso",
  "stability stabilization stabilize stable stably stack stackstand stacktrace staffed stag stage",
  "stager stagese stagger stainless stake stakeholder stale stalemate staleness staler stall stamp",
  "stance stand standard standardization standardize standstill standup staple stapler star stargazer",
  "stark starry starship start starter startup starty starvation starve stash statable state stateful",
  "stateless statement static station stationary statistics status stay stderr stdin stdout steady",
  "steal stealer steel steer steerable stein stem stemmer stencil step stepper stereo steven stevia",
  "steward stick sticker stickiness sticky still stillstand stitch stock stole stolen stone stood stop",
  "stopa stopblock stopgap stoppable stoppage stopper storable storage store storm story storybook",
  "stoup stow straddle straggler straight straighten straightforward strand strange stranger strategic",
  "strategy stratify stray streak stream streamline street strength strengthen stress stretch strict",
  "stricter strictness stride strider strike string strip stripe strive stroke strong stronger struck",
  "structural structure stub stubb stubborn stuck student studio study stuff stumble stun stutter style",
  "stylesheet stylistic stylize stylus sub subagent subclass subdividing subdivision subdomain subframe",
  "subgroup subhead subject subjective sublanguage sublicense sublime submission submit submitter",
  "subnet suboptimal subordinate subordination subrange subscribe subscriber subscript subscription",
  "subsection subsequence subsequent subset substage substance substandard substantial substantiate",
  "substantive substitutable substitute substitution substrate subsume subsystem subtask subtitle",
  "subtle subtlety subtly subtotal subtract subtraction subtractive subtrahend subtype subunit succeed",
  "success successful succession successive successor succinct such suddenly sue suffer suffice",
  "sufficiency sufficient suffix sugar suggest suggestion suggestive suid suit suitable suite sum",
  "summarization summarize summarizer summary summation summer summit summon sun sunburst sunday sunny",
  "sup super superclass superficial superfluous superior superlative superlogical superpower",
  "superrefine superscript supersede supersession supertonic supervise supervision supervisor supper",
  "supplement supplemental supplementary supplier supply support suppose suppress suppression surcharge",
  "sure surface surgery surgical surplus surprise surrender surrogate surround survey survivability",
  "survivable survival survive survivor susceptible suspect suspend suspenders suspense suspension",
  "suspicious sustain sustainable svelte svg swagger swallow swamp swap swarm swash swatch swear sweep",
  "sweeper sweet swell swept swift swing swipe swiss switch switchboard switcher syllable symbol",
  "symbolic symbolization symlink symmetric symmetrical symmetry symptom sync synchronization",
  "synchronize synchronous synonym synonymously synopsis syntactic syntax synthesis synthesism",
  "synthesize synthesizer synthetic system systematic systemic tab tabby tabid table tablet tabloid",
  "tabular tabulated tabulation tack tackle tactical tag tagger tail tailfirst tailor taint take taken",
  "taker talk tall taller tally tamper tan tangent tangential tango tap tape taps tar target task",
  "taskless taste taught tautological tautology tax taxonomy tcp tdd tea teach teachable teal team",
  "teammate teapot tear teardown tech technical technicality technique technology tedious teeth tele",
  "telegram telegraph telemetry telepathy telephone tell tellable temp temperature template tempo",
  "temporal temporality temporary tempt temptation ten tenancy tenant tend tense tension tentative",
  "tenth tenure teredo term terminal terminalization terminate termination terminator termini",
  "terminology terminus ternary terrace territory terror terse tertiary test testable tester text",
  "textarea textbook textile textual texture than thank that thaw the theater theatrically theft their",
  "them thematic theme themselves then theoretical theorize theory there thereafter thereby therefor",
  "therefore thereof thermal these thesis theta they thick thickness thin think thinner thinness third",
  "thirteen thirteenth thirty this thistle thorough thoroughness those though thought thoughtful",
  "thousand thousandfold thrashing thread threat threaten three threshold threw thrice thrift throttle",
  "through throughout throughput throw throwaway thrown thumb thumbnail thumbprint thump thursday thus",
  "tick ticker ticket tidiness tidy tie tied tier tiff tiger tight tighten tighter tilde tile till tilt",
  "tilty time timeless timer timestamp timezone timothy tin tint tiny tip tired tissue title titler tls",
  "to toast today toe together toggle token tokenizer told tolerable tolerance tolerant tolerate tomato",
  "tombstone toml tomorrow ton tone tonight too took tool toolbar toolbox toolchain toolless tooltip",
  "top topass topaz topic topline topmost topological topology tops torch tore torn tort tortious toss",
  "total totality totp touch touchable tough tour tournament tow toward town toy trace traceability",
  "traceable tracer track tracker tractable trade trademark traditional traffic trail trailer train",
  "trait trajectory transact transaction transactional transceiver transcribe transcript transcription",
  "transducer transfer transferable transform transformation transformer transient transit transition",
  "transitional transitive transitivity translate translation translator transliteration translocate",
  "translocation translucency translucent transmission transmit transparency transparent transpile",
  "transpiler transport transporter transpose transposition trap trash travel traversable traversal",
  "traverse travis tray treat treatment tree tref tremolo trend tri triage trial triangle triangulation",
  "trick trickle tricky trigger trillion trim trio trip triple triplet triplicate trivia trivial",
  "triviality trolling trophy trouble trough true truer trump truncate truncation trunk trust",
  "trustworthy truth truthful truthfulness truthiness truthy try ts tsdoc tsv ttl tty tub tuck tuesday",
  "tug tunable tundra tune tunnel turbo turkey turn turnable turner turnkey turnrow turquoise turtle",
  "tutor tutorial tweak tween twelfth twelve twentieth twenty twice twig twin twist twitter two twofold",
  "type typecast typecheck typer typescript typesetting typical typo typographic typography udp uglify",
  "ugly ui ulid ultimate ultra umber umbrella unabbreviated unable unabridged unacceptable unaccepted",
  "unaccounted unacknowledged unacted unadapted unaddable unaddressed unadjusted unadopted unadorned",
  "unadvertised unaffected unaided unaimed unaligned unambiguous unanchored unanimity unanimous",
  "unannotated unannounced unanswerable unanswered unanticipated unapplied unapproved unarchive unarmed",
  "unary unaskable unasked unasserted unassignable unassigned unattached unattended unattested",
  "unattributable unattributed unaudited unauthentic unauthenticated unauthorized unavailability",
  "unavailable unavoidable unaware unbadged unbalanced unbased unbiased unbidden unbind unbindable",
  "unblock unblurred unborn unbound unboxed unbreached unbridged unbroken unbudgeted unbuffered unbuilt",
  "unbundled unbuyable uncached uncalled uncanceled uncancelled uncanonical uncap uncaptioned",
  "uncaptured uncarded uncased uncatchable uncategorized uncaught uncertain uncertainty unchallenged",
  "unchanged unchanging uncharged uncheck uncheckable unchosen uncited unclaimed unclamped unclassed",
  "unclassified unclean unclear unclick unclip unclosable unclosed uncollapsed uncollected uncolored",
  "uncoloured uncommissioned uncommitted uncommon uncompacted uncompiled uncompleted uncompressed",
  "uncomputable unconditional unconfirmed unconnected unconsented unconstrained unconsumed uncontested",
  "uncontrolled unconverted uncopied uncorked uncorrected uncorrelated uncountable uncounted uncovered",
  "uncreated uncropped uncut undatable undated undecidable undecided undeclared undecorated undefined",
  "undeleted undeliverable undelivered undeploy under underestimate undergo underivable underlay",
  "underline underlying underneath underpressure underscore undershoot understand understandable",
  "understate understood undertest underway undesigned undesirable undetectable undetected",
  "undeterminable undetermined undiagnosable undid undifferentiated undimmed undirected undirectional",
  "undisclosed undiscoverable undiscovered undismissed undispatched undisplayed undisputed undisturbed",
  "undo undoable undocumented undone undrained undrawn undue undurable unechoed uneditable unedited",
  "unending unenforced unenrolled unequal unescape unestablished unevaluated uneven uneventful",
  "unexaminable unexamined unexecutable unexecuted unexercised unexpanded unexpected unexpired",
  "unexplained unexportable unexported unexposed unexpressible unfair unfaked unfamiliar unfenced",
  "unfetchable unfetched unfilled unfiltered unfinishable unfinished unfit unfittable unfix unfixable",
  "unflagged unfloored unfocused unfold unfollowed unforced unforeseen unforgeable unfortunately",
  "unframed unfrozen unfulfilled ungenerated ungraceful ungrantable ungranted ungrouped unguarded",
  "unguessable unhand unhandled unhang unhappy unharmed unhashed unhealthy unheard unheld unhelpful",
  "unhidden unhide unhinted unhittable unhook unhurried unicode unicorn unidentifiable unidentified",
  "unidirectional unification uniform unify unignored unilateral unimpeachable unindented unindexed",
  "uninjected uninspected uninstalled uninstaller uninstructed unintegrated unintended unintentionally",
  "uninteresting uninterpretable uninterrupted uninterruptible unintuitive uninvented uninvited union",
  "unique uniqueness unisolated unison unissued unit universal universe university unjoin unjoinable",
  "unjudged unjustified unkeyed unkillable unknow unknowable unknown unlabeled unlanded unlatch",
  "unlaunched unleased unless unlike unlimited unlink unlist unlit unload unlock unlogged unlucky",
  "unmade unmaintained unmanaged unmapped unmarked unmask unmatchable unmatched unmeasurable unmeasured",
  "unmediated unmeetable unmentioned unmerge unmet unmetered unminted unmistakable unmistakably",
  "unmodelled unmodified unmoored unmount unmoved unmute unname unnameable unnarrow unnecessary",
  "unneeded unnoticed unnotified unnumbered unobservable unobserved unobtrusive unoccupied unoffered",
  "unofficial unopenable unopened unopinionated unorderable unordered unowned unpaced unpack unpacker",
  "unpadded unpaged unpainted unpaired unparented unpark unparsed unpartitioned unpassed unpatched",
  "unpause unpermitted unphased unphotographed unpick unpickable unpin unplaced unplanned unplayed",
  "unplug unpolicied unpolled unpopulated unposted unpredictable unpredictably unprefixed unprepared",
  "unpresented unpressed unpriced unprinted unprivileged unprobed unprocessed unprojected unpromoted",
  "unprompted unprotected unprovable unproved unproven unprovisioned unpruned unpublish unpublishable",
  "unpunctuated unpurgeable unpurged unpushed unqualified unqueried unquotable unquote unraced unranked",
  "unreachable unreached unread unreadability unreadable unreadably unready unreaped unreasonable",
  "unreceipted unreclaimable unreclaimed unrecognizable unrecognized unreconcilable unreconciled",
  "unrecordable unrecorded unrecoverable unrecoverably unredacted unredeemable unredeemed unreferenced",
  "unrefused unregistered unrelated unreleased unreliable unreliably unremarkable unremovable",
  "unrenderable unrendered unrepairable unrepaired unrepeatable unreplaced unreported unrepresentable",
  "unrepresentative unrepresented unreproducible unrequested unreserve unresolvable unresolved",
  "unresponsive unrestorable unrestored unrestricted unresumed unretained unretired unreturned",
  "unrevealed unreviewable unreviewed unrevised unrevivable unrevoked unroll unrounded unrouted unrun",
  "unsafe unsaid unsampled unsatisfiable unsatisfied unsavable unsaveable unsaved unsay unsayable",
  "unscannable unscanned unscheduled unscoped unsealed unsearchable unsearched unseeded unseen unselect",
  "unsent unseparated unsequenced unset unsettled unshaped unshifted unshipped unshown unshrinkable",
  "unsignaled unsigned unsized unskilled unslotted unsnooze unsolicited unsorted unsound unsoundness",
  "unspaced unspecified unspellable unspendable unspent unsplit unspoken unspread unstable unstacked",
  "unstaged unstalled unstamped unstar unstarted unstatable unstated unsteered unstick unstoppable",
  "unstopped unstored unstripped unstuck unstyled unsubmitted unsubscribe unsuccessful unsuitable",
  "unsuperseded unsupervised unsupported unsuppressed unsure unswept untagged untaken untaught",
  "unterminated untestable untested unthrottled unticketed untidy until untimed untimely untinted",
  "untitled untoggle untouchable untouched untraceable untraced untracked untransformed untranslatable",
  "untreated untried untrimmed untrue untrust untrustworthy untruth untunable untuned unturned unusable",
  "unusably unused unusual unvalidated unverifiable unverifiably unverified unvisited unwaited unwalked",
  "unwanted unwatchable unwatched unwelcome unwell unwieldy unwind unwire unwise unwitnessed unworthy",
  "unwound unwrap unwritable unwritten unzip up upcoming update updater upgrade upheld uphold upkeep",
  "uplift upload uploader upon upper upright upsert upside upstairs upstart upstream uptake uptime",
  "upvote upward urgency urgent uri url urn us usability usable usage use used useful usefulness",
  "useless user username usual utf utile utility utilization utilize utterance uuid ux vacancy vacant",
  "vacate vacuous vacuum vague vagueness valid validate validation validator validity valuable",
  "valuation value valueless valve van vanilla vanish vantage var variable variance variant variation",
  "variety various varnish vary vast vat vault vector vegetarian veil velocity velvet vendor venture",
  "verb verbatim verbose verbosity verdict verifiable verifiably verification verifier verify versatile",
  "verse version versioner versus vertex vertical vertices very vestigial vet veto via viability viable",
  "vibrate vibration vice victim victor victory video view viewable viewer viewpoint viewport village",
  "vim vindication vinyl violate violation violence violet virgin virtual virtualize virus visibility",
  "visible visibly vision visit visitor visual visualization visualize visualizer vitals vivid",
  "vocabulary voice void volatile volt voltage volume voluntary volunteer vote vouch voucher vow vowel",
  "voyager vpc vpn vuln vulnerability vulnerable wade waffle wait waiter waive waiver wake waker wakeup",
  "wal walk walkable walker wall wallet walnut walrus wander want war ward ware warehouse warm warmth",
  "warmup warn warp warrant warranty wart was wash wasnt wast waste watch watchable watchdog watcher",
  "water watermark watt wav wave wavy wax way ways we weak weaken weaker weakness wear weather weave",
  "web webber webhook webp websocket webster wed wedge wednesday week weekday weekend weigh weight",
  "weird welcome weld well went were werent west wet wether whack what whatever whatsoever wheat wheel",
  "when whenever where whereas wherever whether which whichever while whiskey whisper white whitelist",
  "whiteness whitespace who whoever whole wholesale whom whoops whose why wide widen wider widespread",
  "widget widow width wig wiggle wild wildcard will willow win winding window wine winner winter wipe",
  "wire wise wish wishful wit with withdraw withdrawable withdrawal withdrawn withheld withhold within",
  "without withstand witness wizard wobble woe wok woke wolf wolfram woman won wonder wont woo",
  "woodpecker woodward word wordless wordy wore work workable workbench workday worker workflow",
  "workload workspace worktree world wormer worry worse worsen worst worth worthiness worthless worthy",
  "would wouldnt wound woven wow wrangler wrap wrapper wreckage wren wrench wrinkle writ writability",
  "writable write writeable writer written wrong wronghead wrongness wrote ws xml yak yam yaml yank yap",
  "yardstick yarn yarrow yaw yeah year yellow yeoman yes yesterday yet yew yield yieldable york you",
  "young younger your yourself yourselves zap zebra zed zen zephyr zero zeroize zeta zigzag zip zombi",
  "zombie zonal zone zoneless zoo zoom zstd",
] as const;

export const PLAIN_LEXICON_WORDS: readonly string[] = PLAIN_LEXICON_LINES.flatMap((line) => line.split(" "));

export const ENGLISH_LEXICON: ReadonlySet<string> = new Set(PLAIN_LEXICON_WORDS);

export const FOREIGN_BLOCKLIST: ReadonlySet<string> = new Set([
  "aber", "acca", "activer", "actives", "akia", "alan", "algo", "alle", "amir", "anna",
  "atau", "auch", "avec", "bajo", "bien", "blah", "bosh", "cada", "cand", "carl",
  "ceci", "cela", "cere", "cern", "chai", "chez", "cise", "como", "cond", "conn",
  "continuer", "cosh", "curr", "dang", "dann", "dans", "dari", "dass", "dell", "dengan",
  "deze", "dimanche", "dirk", "doar", "doch", "doit", "donc", "dong", "dopo", "dort",
  "dove", "eens", "elle", "empt", "entro", "eric", "esta", "este", "etre", "fait",
  "faut", "fino", "flix", "fora", "forb", "ford", "geen", "hant", "hanya", "harn",
  "harus", "hexa", "hier", "hist", "ides", "ignorer", "ikke", "ilia", "inte", "invalider",
  "iter", "jake", "jane", "jean", "jeff", "jest", "jiti", "joey", "josh", "kein",
  "knut", "kyle", "leur", "lieu", "ling", "luff", "luke", "luna", "maar", "mais",
  "mani", "marc", "mehr", "mike", "mise", "muss", "naar", "nach", "nein", "nicht",
  "niet", "noch", "nous", "oder", "ohne", "otra", "otro", "otto", "para", "pari",
  "pend", "perm", "pero", "pete", "peut", "pino", "poco", "pour", "prima", "purl",
  "quasi", "quin", "quot", "rand", "resp", "rester", "rien", "salvo", "samp", "sans",
  "sauf", "scad", "sehr", "sein", "sept", "sess", "sich", "sind", "sinh", "skal",
  "skel", "soll", "solo", "sont", "sopra", "sora", "sotto", "sous", "stra", "sunt",
  "tanh", "thon", "tidak", "tobe", "toch", "todo", "toit", "topo", "toto", "tous",
  "tout", "trig", "troy", "trun", "untuk", "valider", "vela", "vers", "vert", "voor",
  "vous", "wang", "weer", "weil", "wenn", "wird", "yang", "yate", "zijn",
]);

// Recognized capitalized software, tool, platform, vendor, and marker names (checked before
// lowercasing so e.g. "Jest" and "TODO" pass while lowercase Polish "jest" and Spanish "todo"
// stay blocked in prose).
const CAPITALIZED_TOOL_NAMES: ReadonlySet<string> = new Set([
  "ARIA", "Airflow", "Angular", "Ansible", "Anthropic", "Apple", "Astro", "Babel", "BigQuery",
  "Biome", "Bitbucket", "Bun", "Caddy", "Cargo", "Chai", "Claude", "Cloudflare", "Codex",
  "Confluence", "Cypress", "Databricks", "Datadog", "Deno", "Discord", "Django", "Docker",
  "Drizzle", "DuckDB", "Elastic", "Elasticsearch", "Electron", "Esbuild", "Eslint", "FastAPI",
  "Fastapi", "Figma", "Firebase", "Flask", "GitHub", "GitLab", "Golang", "Google", "Grafana",
  "GraphQL", "Hono", "JavaScript", "Jest", "Jira", "Jiti", "Kafka", "Kubernetes", "LIFO",
  "Linear", "Linux", "Mocha", "Mongo", "MongoDB", "Netlify", "Next", "Nginx", "Node", "Notion",
  "OpenAI", "Oxlint", "Playwright", "Postgres", "PostgreSQL", "Prettier", "Prisma", "Prometheus",
  "Python", "Rails", "React", "Redis", "Remix", "Rollup", "Ruby", "Rust", "SQLite", "SUID",
  "Sentry", "Slack", "Snowflake", "Storybook", "Stripe", "Supabase", "Svelte", "TODO", "Tailwind",
  "Temporal", "Terraform", "TypeScript", "Vercel", "Vite", "Vitest", "Vue", "Webpack", "Windows",
  "Zod",
]);

const ENGLISH_CONTRACTIONS: ReadonlySet<string> = new Set([
  "cannot", "can't", "won't", "don't", "doesn't", "didn't", "wouldn't", "couldn't",
  "shouldn't", "mustn't", "isn't", "aren't", "wasn't", "weren't", "haven't", "hasn't",
  "hadn't", "it's", "that's", "there's", "what's", "who's", "let's", "they're",
  "we're", "you're", "i'm", "i've", "we've", "they've", "you've", "i'll", "we'll",
  "they'll", "you'll", "it'll", "i'd", "we'd", "they'd", "you'd",
]);

const ENGLISH_PREFIXES = [
  "un", "re", "non", "pre", "post", "auto", "sub", "co", "de", "dis", "mis", "over", "under",
  "inter", "multi", "anti", "semi", "micro", "macro", "self", "out", "up", "down", "back",
] as const;

const DERIVATIONAL_SUFFIXES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["ness", [""]],
  ["iness", ["y"]],
  ["ment", [""]],
  ["ments", [""]],
  ["tion", ["", "e", "te"]],
  ["tions", ["", "e", "te"]],
  ["ation", ["", "e"]],
  ["ations", ["", "e"]],
  ["ition", ["", "e"]],
  ["itions", ["", "e"]],
  ["able", ["", "e"]],
  ["ible", ["", "e"]],
  ["ability", ["", "e"]],
  ["ibility", ["", "e"]],
  ["ful", [""]],
  ["less", [""]],
  ["ity", ["", "e"]],
  ["ities", ["", "e"]],
  ["ize", ["", "e"]],
  ["izes", ["", "e"]],
  ["ized", ["", "e"]],
  ["izing", ["", "e"]],
  ["ise", ["", "e"]],
  ["ises", ["", "e"]],
  ["ised", ["", "e"]],
  ["ising", ["", "e"]],
  ["ization", ["", "e"]],
  ["isations", ["", "e"]],
];

// Heuristic English grammatical cues and common action verbs. Some verbs (such as "ignore",
// "sort", "suspend", "use", and "expire") share forms with other languages; French subject-pronoun
// clauses like "on ignore" are separately rejected by `FRENCH_ON_VERBS`. Shared short words such
// as "on", "or", "in", "is", "do", "of", "for", "but", and "and" are omitted so bare foreign
// clauses are less likely to satisfy the cue check.
const ENGLISH_CUES: ReadonlySet<string> = new Set([
  "add", "added", "adding", "adds", "after", "all", "allow", "allowed", "allowing", "allows",
  "also", "always", "any", "apply", "approve", "are", "avoid", "be", "before", "between",
  "block", "blocked", "blocking", "blocks", "both", "broaden", "build", "by", "can", "can't",
  "check", "clarify", "clear", "close", "could", "cover", "create", "defer", "delete", "deliver",
  "deny", "disable", "disabled", "disabling", "does", "doesn't", "don't", "drop", "during",
  "each", "edit", "enable", "enabled", "enabling", "encrypt", "enforce", "every", "exclude",
  "expand", "expire", "extend", "fix", "from", "get", "handle", "has", "have", "hide", "if",
  "ignore", "include", "included", "includes", "including", "increase", "instead", "into", "isn't",
  "its", "keep", "keeping", "keeps", "link", "load", "log", "make", "may", "merge", "might",
  "move", "must", "narrow", "never", "new", "not", "notify", "off", "old", "only", "onto", "open", "out",
  "over", "parse", "permit", "permits", "pin", "preserve", "prevent", "publish", "read", "reduce",
  "reject", "remove", "removed", "removes", "removing", "rename", "render", "replace", "replaced",
  "replaces", "replacing", "require", "required", "requires", "resolve", "resolves", "restore",
  "restrict", "resume", "retain", "retry", "return", "revert", "rewrite", "rotate", "run", "runs",
  "running", "sanitize", "save", "schedule", "search", "select", "send", "sends", "sending", "set",
  "shall", "ship", "shorten", "should", "show", "simplify", "skip", "sort", "start", "stop",
  "store", "stream", "suspend", "switch", "than", "that", "the", "their", "them", "then", "these",
  "they", "this", "those", "throttle", "through", "tighten", "to", "turn", "under", "unless",
  "until", "up", "update", "updated", "updates", "updating", "upon", "use", "used", "uses",
  "using", "validate", "verify", "wait", "watch", "when", "where", "whether", "while", "widen",
  "will", "with", "within", "without", "won't", "work", "would", "write",
]);

// French present-tense verbs that share spelling with English words in `ENGLISH_CUES` or the
// lexicon and form French subject-pronoun clauses with "on" (e.g. "on ignore", "on vote",
// "on suspend", "on expire", "on sort", "on use").
const FRENCH_ON_VERBS: ReadonlySet<string> = new Set([
  "expire", "ignore", "sort", "suspend", "use", "vote",
]);

// Coordinating and subordinating conjunctions that can join an untranslated clause onto an
// English lead-in without punctuation.
const CLAUSE_CONJUNCTIONS: ReadonlySet<string> = new Set([
  "and", "or", "but", "nor", "yet", "so",
  "while", "whereas", "because", "although", "though",
  "unless", "until", "if", "when", "whenever", "where", "whether",
]);

// Determiners that can introduce a coordinated two-word English noun phrase across "and"/"or"
// when the pair is grounded contiguously in an English source intent (e.g. "in the board column
// and rail panel").
const COORDINATING_NP_DETERMINERS: ReadonlySet<string> = new Set([
  "a", "all", "an", "both", "each", "every", "its", "my", "our", "that", "the", "their", "these",
  "this", "those", "your",
]);

// Shared short function words (such as French pronoun "on") that never belong inside an exempt
// two-word coordinated noun phrase.
const SHARED_FUNCTION_WORDS: ReadonlySet<string> = new Set([
  "a", "an", "as", "at", "but", "by", "do", "for", "if", "in", "is", "no", "of", "on", "or", "so",
  "to",
]);

// Uniquely English inflectional/derivational endings that distinguish genuine English prose
// (e.g. "certificates", "publishing", "enabled", "quarterly", "retries") from bare shared-vocabulary
// Romance phrases (e.g. "Import direct possible.", "Action collective possible.").
const UNIQUELY_ENGLISH_ENDING = /(?:ing|ed|ly|ness|less|ful|ies|ied|icates|ship|hood|ward|wards)$/u;

// Positive indicators of non-English source intents, kept completely independent of ENGLISH_LEXICON
// so unlisted English project or product names in a source intent never misclassify it as foreign.
// Excludes words that also appear in ordinary English or technical text (such as "die", "sin",
// "con", "van", "del", "est", "com", "med", "du", "au", "il", "og", "det", "sem").
const FOREIGN_SOURCE_MARKERS: ReadonlySet<string> = new Set([
  "le", "la", "les", "des", "une", "et", "dans", "pour", "avec", "sans", "sauf", "sont", "aux",
  "el", "los", "las", "para", "pero", "debe", "der", "das", "und", "mit", "nicht", "nur", "muss",
  "het", "een", "niet", "voor", "zijn", "gli", "della", "nel", "senza", "sono", "uma", "ikke",
  "inte", "och", "skal", "doar", "sunt", "pentru", "nie", "jest", "dla", "bez", "tidak", "untuk",
  "yang", "dengan", "dari",
]);

const ASCII_URL_SOURCE = "https?:\\/\\/[A-Za-z0-9\\-._~:/?#[\\]@!$&'()*+,;=%]+";
const ROOT_PATH_SOURCE = "\\/[A-Za-z0-9._-]+(?:\\/[A-Za-z0-9._-]+)*";
const MULTI_SLASH_PATH_SOURCE = "[A-Za-z0-9._-]+(?:\\/[A-Za-z0-9._-]+){2,}";
const KNOWN_DOTTED_SOURCE = "[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*\\.(?:ts|tsx|js|jsx|mjs|cjs|json|jsonl|ndjson|md|css|scss|html|htm|yml|yaml|toml|sql|sh|bash|zsh|py|rs|go|rb|java|kt|swift|c|h|cpp|hpp|txt|png|jpg|jpeg|gif|webp|svg|pdf|csv|tsv|env|lock|xml|ini|cfg|conf|log|com|org|net|io|dev|app|ai|edu|gov)";

const ASCII_URL_EXACT = new RegExp(`^${ASCII_URL_SOURCE}$`);
const ROOT_PATH_EXACT = new RegExp(`^${ROOT_PATH_SOURCE}$`);
const MULTI_SLASH_PATH_EXACT = new RegExp(`^${MULTI_SLASH_PATH_SOURCE}$`);
const KNOWN_DOTTED_IDENTIFIER = new RegExp(`^${KNOWN_DOTTED_SOURCE}$`, "i");
const SHIELDED_TECHNICAL_SPANS = new RegExp(
  `${ASCII_URL_SOURCE}|${ROOT_PATH_SOURCE}|\\b${MULTI_SLASH_PATH_SOURCE}\\b|\\b${KNOWN_DOTTED_SOURCE}\\b`,
  "gi",
);
const BARE_HTML_TAG = /<\/?[a-zA-Z][a-zA-Z0-9-]*\s*\/?>/g;
const SAFE_MARKDOWN_LINK = /!?\[([^\]]+)\]\((?:https?:\/\/|\/)[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+\)/g;

function hasBaseWord(stem: string): boolean {
  return stem.length >= 3 && ENGLISH_LEXICON.has(stem);
}

function isInflectedEnglishWord(word: string): boolean {
  if (FOREIGN_BLOCKLIST.has(word)) return false;
  if (ENGLISH_LEXICON.has(word)) return true;
  if (word.endsWith("ies") && hasBaseWord(word.slice(0, -3) + "y")) return true;
  if (word.endsWith("es") && (hasBaseWord(word.slice(0, -2)) || hasBaseWord(word.slice(0, -1)))) return true;
  if (word.endsWith("s") && !word.endsWith("ss") && hasBaseWord(word.slice(0, -1))) return true;
  if (word.endsWith("ied") && hasBaseWord(word.slice(0, -3) + "y")) return true;
  if (word.endsWith("ed")) {
    if (hasBaseWord(word.slice(0, -2)) || hasBaseWord(word.slice(0, -1))) return true;
    if (/([bcdfghjklmnpqrstvwxz])\1ed$/.test(word) && hasBaseWord(word.slice(0, -3))) return true;
  }
  if (word.endsWith("ying") && hasBaseWord(word.slice(0, -4) + "ie")) return true;
  if (word.endsWith("ing")) {
    if (hasBaseWord(word.slice(0, -3)) || hasBaseWord(word.slice(0, -3) + "e")) return true;
    if (/([bcdfghjklmnpqrstvwxz])\1ing$/.test(word) && hasBaseWord(word.slice(0, -4))) return true;
  }
  if (word.endsWith("est")) {
    if (hasBaseWord(word.slice(0, -3)) || hasBaseWord(word.slice(0, -2))) return true;
    if (/([bcdfghjklmnpqrstvwxz])\1est$/.test(word) && hasBaseWord(word.slice(0, -4))) return true;
  }
  if (word.endsWith("iest") && hasBaseWord(word.slice(0, -4) + "y")) return true;
  if (word.endsWith("ily") && hasBaseWord(word.slice(0, -3) + "y")) return true;
  if (word.endsWith("ally") && (hasBaseWord(word.slice(0, -4) + "al") || hasBaseWord(word.slice(0, -4)))) return true;
  if (
    word.endsWith("ly") &&
    (hasBaseWord(word.slice(0, -2)) || hasBaseWord(word.slice(0, -2) + "e") || hasBaseWord(word.slice(0, -2) + "le"))
  ) {
    return true;
  }
  for (const [suffix, replacements] of DERIVATIONAL_SUFFIXES) {
    if (!word.endsWith(suffix)) continue;
    const stem = word.slice(0, -suffix.length);
    for (const replacement of replacements) {
      if (hasBaseWord(stem + replacement)) return true;
    }
  }
  return false;
}

function isEnglishWord(raw: string): boolean {
  const rawBase = raw.replace(/['’]s$/u, "");
  if (CAPITALIZED_TOOL_NAMES.has(rawBase)) return true;
  const normalized = raw.toLowerCase().replace(/’/g, "'");
  if (ENGLISH_CONTRACTIONS.has(normalized)) return true;
  let word = normalized;
  if (word.endsWith("'s")) word = word.slice(0, -2);
  else if (word.endsWith("s'")) word = word.slice(0, -1);
  if (word.includes("'") || !/^[a-z]+$/.test(word)) return false;
  if (isInflectedEnglishWord(word)) return true;
  for (const prefix of ENGLISH_PREFIXES) {
    if (word.startsWith(prefix) && word.length - prefix.length >= 3 && isInflectedEnglishWord(word.slice(prefix.length))) {
      return true;
    }
  }
  return false;
}

const NON_LATIN_LETTER = /(?!\p{Script=Latin})\p{L}/u;
const NON_ASCII_LATIN = /[À-ÖØ-öø-ÿĀ-ɏḀ-ỿ]/u;
const NON_ENGLISH_PUNCTUATION = /[«»¡¿„\u3000-\u303F\uFF01-\uFF60]/u;
const TITLE_CASE_PROPER_NAME = /^[A-Z][a-z]+(?:['’]s)?$/;
const SHORT_ASCII_ACRONYM = /^[A-Z]{2,5}(?:['’]s|s)?$/;

function normalizeLiteral(value: string): string {
  return value.trim().replace(/[.?!,:;]+$/u, "").trim();
}

/**
 * Independent source-language detector relying only on positive non-English script, accent,
 * elision, and foreign function-word evidence (never coupled to `ENGLISH_LEXICON`).
 * Requires either strong non-ASCII/elision evidence or at least two lowercase foreign markers
 * outnumbering English cues so a single shared word in an English source intent never
 * misclassifies it as foreign.
 */
function hasNonEnglishSourceText(text: string): boolean {
  const withoutSingleTokenLiterals = text
    .replace(/`[^\s`]+`|"[^\s"]+"|“[^\s”]+”/g, " ")
    .trim();
  if (!withoutSingleTokenLiterals) return false;
  if (
    NON_LATIN_LETTER.test(withoutSingleTokenLiterals) ||
    NON_ASCII_LATIN.test(withoutSingleTokenLiterals) ||
    NON_ENGLISH_PUNCTUATION.test(withoutSingleTokenLiterals)
  ) {
    return true;
  }
  if (/\b(?:l|d|n|qu)['’][a-z]/iu.test(withoutSingleTokenLiterals)) return true;
  const rawWords = withoutSingleTokenLiterals.match(/\b[A-Za-z]+\b/g);
  if (!rawWords) return false;
  let foreignMarkers = 0;
  let englishCues = 0;
  for (const raw of rawWords) {
    const lower = raw.toLowerCase();
    if (raw === lower && FOREIGN_SOURCE_MARKERS.has(lower)) {
      foreignMarkers++;
    } else if (ENGLISH_CUES.has(lower) || (raw === lower && UNIQUELY_ENGLISH_ENDING.test(lower))) {
      englishCues++;
    }
  }
  return foreignMarkers >= 2 && foreignMarkers > englishCues;
}

function isUnlistedProperName(
  word: string,
  isAllCapsClause: boolean,
): boolean {
  if (isAllCapsClause) return false;
  const base = word.replace(/['’]s$/u, "");
  if (FOREIGN_BLOCKLIST.has(base.toLowerCase())) return false;
  return SHORT_ASCII_ACRONYM.test(word) || TITLE_CASE_PROPER_NAME.test(word);
}

/**
 * Extracts single-token literals that appeared explicitly delimited in `sourceTexts`.
 * Multi-word spans (such as quoted constraints like `"sauf dimanche"`) are never eligible
 * as exempt literals and always stay in prose for full English validation.
 */
function extractSingleTokenSourceLiterals(sourceTexts: readonly string[]): ReadonlySet<string> {
  const literals = new Set<string>();
  const pattern = /`([^`]+)`|"([^"]+)"|“([^”]+)”/g;
  for (const text of sourceTexts) {
    for (const match of text.matchAll(pattern)) {
      const literal = normalizeLiteral(match[1] ?? match[2] ?? match[3] ?? "");
      if (literal && !/\s/.test(literal)) literals.add(literal);
    }
  }
  return literals;
}

/**
 * Single owner of technical identifier and delimited source-literal exemptions.
 * Every whitespace token (whether delimited by quotes/backticks or bare) passes through this
 * function once; tokens it declines remain in prose for full English word validation.
 */
function isExemptToken(rawToken: string, allowedLiterals: ReadonlySet<string> | null): boolean {
  const trimmed = rawToken
    .replace(/^\*+|\*+$/g, "")
    .replace(/^[([!]+|[),.;:!?\]*]+$/g, "");
  if (!trimmed) return false;
  let core = trimmed;
  let delimited = false;
  if (
    (trimmed.startsWith("`") && trimmed.endsWith("`")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("“") && trimmed.endsWith("”"))
  ) {
    core = normalizeLiteral(trimmed.slice(1, -1));
    delimited = true;
  }
  if (!core) return false;
  if (delimited && allowedLiterals !== null && allowedLiterals.has(core)) return true;
  return (
    ASCII_URL_EXACT.test(core) ||
    ROOT_PATH_EXACT.test(core) ||
    MULTI_SLASH_PATH_EXACT.test(core) ||
    KNOWN_DOTTED_IDENTIFIER.test(core) ||
    /^--?[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(core) ||
    /^[a-zA-Z0-9]+_[a-zA-Z0-9_]+$/.test(core) ||
    /^(?:[a-z]+[A-Z][a-zA-Z0-9]*|[A-Z][a-z]+[A-Z][a-zA-Z0-9]*)$/.test(core) ||
    /^(?=[a-zA-Z0-9-]*\d)(?=[a-zA-Z0-9-]*[a-zA-Z])[a-zA-Z0-9-]+$/.test(core)
  );
}

/**
 * Shields ASCII URLs, root-relative and multi-segment paths, and known-extension filenames/domains
 * from internal punctuation splits (such as ":" in "https://", "/" in paths, or "." in
 * "ReviewModal.tsx"), then splits on sentence and clause delimiters (`.`, `!`, `?`, `;`, `,`, `:`,
 * `(`, `)`, `[`, `]`, `{`, `}`, `|`, `/`, `—`, `–`, and spaced ` - `) regardless of surrounding
 * whitespace.
 */
interface ClauseSegment {
  text: string;
  precededByComma: boolean;
}

function splitIntoClauses(text: string): ClauseSegment[] {
  const shieldedSpans: string[] = [];
  const shielded = text.replace(SHIELDED_TECHNICAL_SPANS, (match) => {
    const index = shieldedSpans.push(match) - 1;
    return `\uE000${index}\uE001`;
  });
  const tokens = shielded.split(/([.!?;,:()[\]{}|/—–]+|\s+-\s+)/);
  const result: ClauseSegment[] = [];
  let precededByComma = false;
  for (let i = 0; i < tokens.length; i++) {
    const part = tokens[i]!;
    if (i % 2 === 1) {
      precededByComma = part.trim() === ",";
      continue;
    }
    const restored = part.replace(/\uE000(\d+)\uE001/g, (_, idx) => shieldedSpans[Number(idx)] ?? "").trim();
    if (restored) {
      result.push({ text: restored, precededByComma });
      precededByComma = false;
    }
  }
  return result;
}

function hasEnglishCue(words: readonly string[]): boolean {
  return words.some(
    (word) => ENGLISH_CUES.has(word) || UNIQUELY_ENGLISH_ENDING.test(word),
  );
}

function isFrenchOnClause(words: readonly string[]): boolean {
  return words.length >= 2 && words[0] === "on" && FRENCH_ON_VERBS.has(words[1]!);
}

function isContiguousPair(first: string, second: string, haystack: readonly string[]): boolean {
  for (let i = 0; i + 1 < haystack.length; i++) {
    if (haystack[i] === first && haystack[i + 1] === second) return true;
  }
  return false;
}

interface ClauseWord {
  lower: string;
  properName: boolean;
}

interface ConjunctionSegment {
  conjunction: string | null;
  words: ClauseWord[];
}

function splitOnConjunctions(words: readonly ClauseWord[]): ConjunctionSegment[] {
  const parts: ConjunctionSegment[] = [];
  let conjunction: string | null = null;
  let current: ClauseWord[] = [];
  for (const word of words) {
    if (CLAUSE_CONJUNCTIONS.has(word.lower)) {
      if (current.length > 0) {
        parts.push({ conjunction, words: current });
        current = [];
      }
      conjunction = word.lower;
    } else {
      current.push(word);
    }
  }
  if (current.length > 0) parts.push({ conjunction, words: current });
  return parts;
}

function isDeterminerCoordinatedNounPair(
  prevWords: readonly string[],
  conjunction: string | null,
  words: readonly string[],
  englishSourceWordLists: readonly (readonly string[])[],
): boolean {
  if ((conjunction !== "and" && conjunction !== "or") || words.length !== 2) return false;
  const [first, second] = words;
  if (SHARED_FUNCTION_WORDS.has(first!) || SHARED_FUNCTION_WORDS.has(second!)) return false;
  const det2 = prevWords.length >= 2 ? prevWords[prevWords.length - 2] : undefined;
  const det3 = prevWords.length >= 3 ? prevWords[prevWords.length - 3] : undefined;
  if (
    !(det2 !== undefined && COORDINATING_NP_DETERMINERS.has(det2)) &&
    !(det3 !== undefined && COORDINATING_NP_DETERMINERS.has(det3))
  ) {
    return false;
  }
  return englishSourceWordLists.some((sourceWords) => isContiguousPair(first!, second!, sourceWords));
}

function normalizeSourceWords(text: string): string[] {
  return text.toLowerCase().replace(/’/g, "'").match(/[a-z]+/g) ?? [];
}

function isTokenSubsequence(needle: readonly string[], haystack: readonly string[]): boolean {
  let idx = 0;
  for (const word of haystack) {
    if (word === needle[idx]) {
      idx++;
      if (idx === needle.length) return true;
    }
  }
  return false;
}

/**
 * Heuristic English prose gate for AI intent summaries.
 *
 * Segmentation and checks:
 * - Ignores bare attribute-less HTML tags (`<em>`) and unwraps Markdown links/images whose
 *   destinations are ASCII URLs or root-relative paths (`[the guide](/guide)` -> `the guide`),
 *   keeping HTML attributes and non-URL link destinations in prose because the Attention Inbox
 *   displays them literally.
 * - Splits the remaining text via `splitIntoClauses`: shields ASCII URLs, root-relative and
 *   multi-segment paths, and known-extension filenames/domains, then splits on `.`, `!`, `?`, `;`,
 *   `,`, `:`, `(`, `)`, `[`, `]`, `{`, `}`, `|`, `/`, `—`, `–`, and spaced ` - ` regardless of
 *   surrounding whitespace.
 * - Exempts tokens approved by the single owner `isExemptToken` (code identifiers, known-extension
 *   filenames/domains, URLs/paths, or single-token literals explicitly delimited in `sourceTexts`).
 * - Rejects non-Latin letters, non-ASCII Latin letters, non-English/CJK punctuation, and any
 *   non-exempt prose word outside `ENGLISH_LEXICON` (plus standard English inflections and
 *   `CAPITALIZED_TOOL_NAMES`), rejecting words in `FOREIGN_BLOCKLIST`. Unlisted ASCII proper names
 *   (TitleCase names and short ASCII acronyms outside all-caps clauses and `FOREIGN_BLOCKLIST`) are
 *   tolerated when recognized English words in the clause are at least as numerous as unlisted
 *   proper names (or for a single proper name in a comma-separated list inside an English sentence).
 * - Applies a cue heuristic requiring every letter-bearing segment (and every sub-clause of 2 or
 *   more words separated by a conjunction in `CLAUSE_CONJUNCTIONS`) to include at least one word in
 *   `ENGLISH_CUES` (a heuristic signal list that omits `"and"` and shared short words like
 *   `"on"`/`"or"`/`"in"`/`"for"`) or a uniquely English inflectional ending (`UNIQUELY_ENGLISH_ENDING`),
 *   while rejecting French `on <verb>` clauses matched by `FRENCH_ON_VERBS`. Two-word `"and"`/`"or"`
 *   tails are also accepted when they pair an unlisted proper name with a known English word (such
 *   as `"and Kotlin support"`) or immediately follow a determiner phrase and appear contiguously in
 *   an English source intent (such as `"in the board column and rail panel"`). Single-word
 *   comma-separated list items (such as `"Kotlin"` in `"Add Java, Kotlin, and Scala support."`)
 *   rely on an English cue elsewhere in the sentence.
 * - When `sourceTexts` contain positive non-English indicators (`hasNonEnglishSourceText`), also
 *   rejects segments whose words form an in-order subsequence echoed from that non-English source.
 *
 * Limits:
 * - This is a deterministic lexicon and heuristic gate rather than a full natural-language parser.
 *   Valid English summaries containing lowercase words outside `ENGLISH_LEXICON`, short delimited
 *   fragments, or ungrounded 2+ word conjunction-joined noun phrases lacking an accepted cue will
 *   trigger the English rewrite or neutral English fallback; conversely, contrived non-English
 *   prose composed exclusively of English-lexicon words that also include a heuristic cue in every
 *   checked segment cannot be distinguished syntactically without external models.
 */
export function isEnglishProse(text: string, sourceTexts?: readonly string[]): boolean {
  if (!/\p{L}/u.test(text)) return true;
  const allowedLiterals = sourceTexts?.length ? extractSingleTokenSourceLiterals(sourceTexts) : null;
  const nonEnglishSourceWordLists = (sourceTexts ?? [])
    .filter(hasNonEnglishSourceText)
    .map(normalizeSourceWords);
  const englishSourceWordLists = nonEnglishSourceWordLists.length === 0
    ? (sourceTexts ?? []).map(normalizeSourceWords).filter((words) => hasEnglishCue(words))
    : [];

  const normalizedMarkup = text
    .replace(BARE_HTML_TAG, " ")
    .replace(SAFE_MARKDOWN_LINK, "$1");
  const clauses = splitIntoClauses(normalizedMarkup);
  let totalProseWords = 0;
  let sentenceHasCue = false;

  for (const { text: clause, precededByComma } of clauses) {
    const clauseLetters = clause.replace(/[^A-Za-z]/g, "");
    const isAllCapsClause = clauseLetters.length >= 4 && clauseLetters === clauseLetters.toUpperCase();
    const clauseWords: ClauseWord[] = [];
    let knownEnglishWords = 0;
    let unlistedProperNames = 0;
    for (const rawToken of clause.split(/\s+/)) {
      if (!rawToken || isExemptToken(rawToken, allowedLiterals)) continue;
      if (NON_LATIN_LETTER.test(rawToken) || NON_ASCII_LATIN.test(rawToken) || NON_ENGLISH_PUNCTUATION.test(rawToken)) {
        return false;
      }
      const words = rawToken.match(/[A-Za-z]+(?:['’-][A-Za-z0-9]+)*/g);
      if (!words) continue;
      for (const word of words) {
        const parts = word.split("-");
        const lower = word.toLowerCase().replace(/’/g, "'");
        if (parts.every((part) => /^\d+$/.test(part) || isEnglishWord(part))) {
          knownEnglishWords++;
          const isMidClauseProper = !isAllCapsClause && clauseWords.length > 0 && TITLE_CASE_PROPER_NAME.test(word);
          clauseWords.push({
            lower,
            properName: isMidClauseProper || CAPITALIZED_TOOL_NAMES.has(word.replace(/['’]s$/u, "")),
          });
        } else if (
          isUnlistedProperName(word, isAllCapsClause) ||
          (parts.length > 1 && parts.every((part) =>
            /^\d+$/.test(part) ||
            isEnglishWord(part) ||
            isUnlistedProperName(part, isAllCapsClause)))
        ) {
          unlistedProperNames++;
          clauseWords.push({ lower, properName: true });
        } else {
          return false;
        }
      }
    }
    if (clauseWords.length === 0) continue;
    totalProseWords += clauseWords.length;
    const lowered = clauseWords.map((word) => word.lower);
    if (isFrenchOnClause(lowered)) return false;

    const isSingleCommaListItem = precededByComma && clauseWords.length === 1;
    if (!isSingleCommaListItem && (knownEnglishWords === 0 || knownEnglishWords < unlistedProperNames)) {
      return false;
    }

    const clauseHasCue = hasEnglishCue(lowered);
    if (clauseHasCue) sentenceHasCue = true;

    const subClauses = splitOnConjunctions(clauseWords);
    const hasProperNameListTail = precededByComma &&
      subClauses.length === 1 &&
      subClauses[0]!.conjunction !== null &&
      subClauses[0]!.words.length === 2 &&
      subClauses[0]!.words.some((w) => w.properName) &&
      subClauses[0]!.words.every((w) => !SHARED_FUNCTION_WORDS.has(w.lower));

    if (!clauseHasCue && !isSingleCommaListItem && !hasProperNameListTail) return false;

    for (let i = 0; i < subClauses.length; i++) {
      const sub = subClauses[i]!;
      const subLowered = sub.words.map((w) => w.lower);
      if (isFrenchOnClause(subLowered)) return false;
      if (sub.words.length < 2 || hasEnglishCue(subLowered)) continue;
      const isProperNameTail =
        (sub.conjunction === "and" || sub.conjunction === "or") &&
        sub.words.length === 2 &&
        sub.words.some((w) => w.properName) &&
        sub.words.every((w) => !SHARED_FUNCTION_WORDS.has(w.lower));
      if (isProperNameTail) continue;
      const prevWords = i > 0 ? subClauses[i - 1]!.words.map((w) => w.lower) : [];
      if (!isDeterminerCoordinatedNounPair(prevWords, sub.conjunction, subLowered, englishSourceWordLists)) {
        return false;
      }
    }
    if (nonEnglishSourceWordLists.length > 0) {
      const flatWords = lowered.flatMap((word) => word.match(/[a-z]+/g) ?? []);
      if (nonEnglishSourceWordLists.some((sourceWords) => isTokenSubsequence(flatWords, sourceWords))) {
        return false;
      }
    }
  }
  return totalProseWords > 0 && sentenceHasCue;
}
