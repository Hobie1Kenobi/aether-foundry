"""Satirical commercial spot generator for W-VICE 560 AM.

Prioritizes Hobie's real products (TrustSettle, Aether Foundry, Liberty ChainGuard Consulting)
alongside original fictional Palmetto Bay local flavor spots. Zero GTA trademarks.
"""

from __future__ import annotations

from dataclasses import dataclass

from .tts_engine import Utterance


@dataclass(frozen=True)
class AdSpot:
    spot_id: str
    brand: str
    category: str  # "product" | "local_flavor"
    lines: tuple[Utterance, ...]


AD_CATALOG: dict[str, AdSpot] = {
    # --- PRIORITY REAL PRODUCTS: TRUSTSETTLE (XRPL INSTANT SETTLEMENT) ---
    "trustsettle_wire": AdSpot(
        spot_id="trustsettle_wire",
        brand="TrustSettle",
        category="product",
        lines=(
            Utterance(
                "ad_hardsell",
                "Picture this. It is Friday at three oh two PM in Palmetto Bay. You just closed the biggest deal of your quarter, and you ask your legacy bank to wire the funds. The branch manager laughs, hands you a forty-five dollar fee receipt, and tells you the money might arrive sometime next Wednesday, assuming it is not National Banker Appreciation Day.",
                200,
            ),
            Utterance(
                "ad_corporate",
                "Stop financing your business on nineteen-seventies plumbing. TrustSettle brings instant, deterministic settlement powered by the XRP Ledger straight to your treasury desk. No five-day holds. No mystery correspondent banks taking a slice in three different time zones. Just verified settlement in seconds, twenty-four hours a day, including weekends.",
                200,
            ),
            Utterance(
                "ad_fineprint",
                "TrustSettle. Because waiting four business days for your own money is a personality flaw. Ask your CFO why they still love fax machines.",
                180,
            ),
        ),
    ),
    "trustsettle_friday": AdSpot(
        spot_id="trustsettle_friday",
        brand="TrustSettle",
        category="product",
        lines=(
            Utterance(
                "ad_local",
                "Hey honey, did our supplier payment clear yet? No, the bank said the wire is currently taking a scenic cruise through three intermediary clearinghouses and a guy named Gary in Delaware who only works Tuesdays.",
                200,
            ),
            Utterance(
                "ad_hardsell",
                "Why are you paying speedboat prices for rowboat settlement? Switch to TrustSettle. Built on XRPL rails for near-instant finality, rock-bottom transaction costs, and transparent cryptographic proof that the money actually moved before your coffee even cools off.",
                200,
            ),
            Utterance(
                "ad_corporate",
                "Whether you are settling cross-border invoices or moving working capital on a Sunday night, TrustSettle settles when business happens, not when a branch lobby unlocks at nine AM.",
                180,
            ),
            Utterance(
                "ad_fineprint",
                "TrustSettle. Instant XRPL settlement for businesses that prefer moving money over watching spinning hourglasses.",
                180,
            ),
        ),
    ),
    "trustsettle_pigeon": AdSpot(
        spot_id="trustsettle_pigeon",
        brand="TrustSettle",
        category="product",
        lines=(
            Utterance(
                "ad_corporate",
                "Fun fact. A moderately motivated carrier pigeon can fly from Palmetto Bay to Orlando in about four hours. A traditional commercial bank wire can take up to five business days, cost fifty bucks, and still vanish into a compliance purgatory because somebody misspelled Boulevard.",
                200,
            ),
            Utterance(
                "ad_hardsell",
                "Fire the pigeons. Upgrade to TrustSettle. Instant settlement on the XRP Ledger with verifiable ledger finality in three to five seconds. No surprise wire surcharges, no banking-hour curfews, and no pretending ACH is cutting-edge technology.",
                200,
            ),
            Utterance(
                "ad_fineprint",
                "TrustSettle. Real-time settlement for operators who refuse to run a twenty-first century company on dial-up banking.",
                180,
            ),
        ),
    ),
    # --- PRIORITY REAL PRODUCTS: AETHER FOUNDRY (AUTONOMOUS AI TOOLS & AGENTS) ---
    "aether_meetings": AdSpot(
        spot_id="aether_meetings",
        brand="Aether Foundry",
        category="product",
        lines=(
            Utterance(
                "ad_corporate",
                "Raise your hand if your company just spent four hours in a conference room holding a pre-alignment meeting to schedule the alignment meeting about the spreadsheet nobody updates. Put your hand down. You are bleeding payroll.",
                200,
            ),
            Utterance(
                "ad_hardsell",
                "Meet Aether Foundry. Autonomous AI tools and operational agents engineered to actually execute work instead of generating inspirational slide decks about synergy. From automated monitoring and research pipelines to structured operational workflows, Aether Foundry builds agents that show up on time, never ask for an offsite retreat, and ship measurable output.",
                200,
            ),
            Utterance(
                "ad_fineprint",
                "Aether Foundry. Autonomous systems built for real operators. Side effects may include canceling ninety percent of your recurring Tuesday calendar invites.",
                180,
            ),
        ),
    ),
    "aether_intern": AdSpot(
        spot_id="aether_intern",
        brand="Aether Foundry",
        category="product",
        lines=(
            Utterance(
                "ad_local",
                "Look, we all love Kevin from operations, but Kevin just spent six hours copying and pasting twelve CSV files while listening to a podcast about cold plunges, and he still forgot row forty-seven.",
                200,
            ),
            Utterance(
                "ad_hardsell",
                "Give Kevin his sanity back and put Aether Foundry on the repetitive grind. Aether Foundry builds autonomous AI agents and custom tooling that monitor feeds, audit workflows, assemble reports, and run twenty-four seven without ever complaining that the breakroom espresso machine is broken.",
                200,
            ),
            Utterance(
                "ad_corporate",
                "Stop duct-taping twelve bloated SaaS subscriptions together and praying they talk to each other. Deploy focused autonomous machines from Aether Foundry.",
                180,
            ),
            Utterance(
                "ad_fineprint",
                "Aether Foundry. Practical AI automation for teams that measure success in shipped work, not buzzwords.",
                180,
            ),
        ),
    ),
    "aether_nightshift": AdSpot(
        spot_id="aether_nightshift",
        brand="Aether Foundry",
        category="product",
        lines=(
            Utterance(
                "ad_hardsell",
                "It is three in the morning on the Vice Coast. Your competitors are asleep. Your enterprise software vendor is charging you twenty thousand dollars a month for a dashboard nobody logs into. Meanwhile, an Aether Foundry agent is quietly pulling data, verifying outputs, logging telemetry, and preparing your morning briefing.",
                200,
            ),
            Utterance(
                "ad_corporate",
                "Aether Foundry designs autonomous agent systems and developer-grade tools that turn manual operational chaos into repeatable, auditable execution. Less corporate theater. More finished work.",
                200,
            ),
            Utterance(
                "ad_fineprint",
                "Aether Foundry. Because your best employee should not require a three-hour catered lunch to read a log file.",
                180,
            ),
        ),
    ),
    # --- PRIORITY REAL PRODUCTS: LIBERTY CHAINGUARD CONSULTING (CYBERSECURITY & COMPLIANCE) ---
    "lcg_stickynote": AdSpot(
        spot_id="lcg_stickynote",
        brand="Liberty ChainGuard Consulting",
        category="product",
        lines=(
            Utterance(
                "ad_local",
                "Quick security pop quiz for every business owner listening in Palmetto Bay. Is your production database password currently written on a neon yellow sticky note taped to the front desk monitor, and is that password Palmetto Twenty Twenty-Six exclamation point?",
                200,
            ),
            Utterance(
                "ad_corporate",
                "If you just reached for that sticky note, call Liberty ChainGuard Consulting before a teenager in a hoodie owns your entire payroll server. Liberty ChainGuard delivers battle-tested cybersecurity architecture, API hardening, and real-world compliance consulting for organizations that cannot afford to learn about zero-trust from a ransom note.",
                200,
            ),
            Utterance(
                "ad_fineprint",
                "Liberty ChainGuard Consulting. Because hope is not an incident response plan, and your nephew who built a gaming PC is not a CISO.",
                180,
            ),
        ),
    ),
    "lcg_audit": AdSpot(
        spot_id="lcg_audit",
        brand="Liberty ChainGuard Consulting",
        category="product",
        lines=(
            Utterance(
                "ad_corporate",
                "Nothing ruins a sunny Palmetto Bay morning quite like an enterprise client asking for your security posture, your access-control matrix, and your API hardening report while your IT guy quietly hides under his desk eating dry ramen.",
                200,
            ),
            Utterance(
                "ad_hardsell",
                "Bring in Liberty ChainGuard Consulting. Real security engineers who lock down your infrastructure, harden your APIs, tighten your identity controls, and get your compliance house in order without burying you in three hundred pages of recycled boilerplate.",
                200,
            ),
            Utterance(
                "ad_fineprint",
                "Liberty ChainGuard Consulting. Serious cybersecurity and compliance for companies that prefer passing audits over drafting apology press releases.",
                180,
            ),
        ),
    ),
    "lcg_breach": AdSpot(
        spot_id="lcg_breach",
        brand="Liberty ChainGuard Consulting",
        category="product",
        lines=(
            Utterance(
                "ad_hardsell",
                "Every week another company sends out that classic email. We take your privacy very seriously, which is why we left an unencrypted customer bucket sitting open on the public internet since twenty twenty-two.",
                200,
            ),
            Utterance(
                "ad_corporate",
                "Do not become tomorrow morning's punchline on W-VICE 560 AM. Liberty ChainGuard Consulting audits your attack surface, tests your defenses, locks down your cloud and Web3 endpoints, and builds practical security controls that actually hold up under pressure.",
                200,
            ),
            Utterance(
                "ad_fineprint",
                "Liberty ChainGuard Consulting. Lock the vault before somebody drives a forklift through the lobby.",
                180,
            ),
        ),
    ),
    # --- FICTIONAL PALMETTO BAY LOCAL FLAVOR SPOTS ---
    "mannys_bail_jetski": AdSpot(
        spot_id="mannys_bail_jetski",
        brand="Manny's 24-Hour Bail Bonds & Jet-Ski Rental",
        category="local_flavor",
        lines=(
            Utterance(
                "ad_hardsell",
                "Did a minor misunderstanding with Palmetto Bay Marine Patrol interrupt your three-day weekend? Hi, I am Manny, owner of Manny's Twenty-Four Hour Bail Bonds and Jet-Ski Rental down on Pelican Wharf!",
                200,
            ),
            Utterance(
                "ad_local",
                "Why waste a perfectly good felony arraignment sitting around the house when Manny can have you out on bond by noon and doing forty knots across the bay by two PM? Mention W-VICE 560 AM and get ten percent off your surety fee plus a free waterproof pouch for your ankle monitor!",
                200,
            ),
            Utterance(
                "ad_fineprint",
                "Manny's Bail Bonds and Jet-Ski Rental. Must remain within county maritime boundaries. Life jackets optional, court dates technically mandatory.",
                180,
            ),
        ),
    ),
    "sovereign_palms": AdSpot(
        spot_id="sovereign_palms",
        brand="Sovereign Palms Ultra-Luxury Condos",
        category="local_flavor",
        lines=(
            Utterance(
                "ad_corporate",
                "Imagine waking up in the heart of Palmetto Bay to sweeping, unobstructed views of the municipal desalination plant and six lanes of stationary morning traffic. Welcome to Sovereign Palms Ultra-Luxury Residences.",
                200,
            ),
            Utterance(
                "ad_local",
                "Our four-hundred-square-foot studio penthouses start at just one point nine million dollars, featuring artisanal exposed drywall, a valet who judges your car out loud, and a rooftop infinity puddle overlooking the county courthouse.",
                200,
            ),
            Utterance(
                "ad_fineprint",
                "Sovereign Palms. HOA dues start at four thousand two hundred dollars monthly and do not include air conditioning, parking, or permission to own a dog heavier than a burrito.",
                180,
            ),
        ),
    ),
    "gator_volt": AdSpot(
        spot_id="gator_volt",
        brand="Gator-Volt Xtreme Energy Drink",
        category="local_flavor",
        lines=(
            Utterance(
                "ad_hardsell",
                "Tired of energy drinks that merely wake you up? Try Gator-Volt Xtreme! The only Vice Coast beverage engineered to let you hear colors, see Wi-Fi signals, and reorganize your entire garage at two forty-five in the morning!",
                200,
            ),
            Utterance(
                "ad_local",
                "Now available in three aggressively coastal flavors: Swamp Lime Surge, Hurricane Diesel, and Unpaid Parking Ticket Punch! Packed with seven hundred milligrams of mysterious botanical enthusiasm and zero percent FDA approval!",
                200,
            ),
            Utterance(
                "ad_fineprint",
                "Warning. Do not operate heavy machinery, jet skis, or group-chat keyboards within six hours of consuming Gator-Volt Xtreme. Gator-Volt is not legally classified as a liquid in three parishes.",
                180,
            ),
        ),
    ),
    "bramwell_hoa": AdSpot(
        spot_id="bramwell_hoa",
        brand="Bramwell, Sterling & Associates — HOA Litigation",
        category="local_flavor",
        lines=(
            Utterance(
                "ad_corporate",
                "Is your neighbor's lawn a reckless three-sixteenths of an inch over the Coral Crest community limit? Did someone on your cul-de-sac paint their front door Sunset Eggshell instead of Approved Alabaster Whisper?",
                200,
            ),
            Utterance(
                "ad_hardsell",
                "Call the ruthless suburban gladiators at Bramwell, Sterling and Associates! For twenty years we have weaponized binder clips, laser tape measures, and passive-aggressive certified mail to protect property values and ruin neighborhood barbecues across Palmetto Bay.",
                200,
            ),
            Utterance(
                "ad_fineprint",
                "Bramwell, Sterling and Associates. First consultation costs six hundred dollars. Breathing loudly in the waiting room incurs a thirty-five dollar decorum fee.",
                180,
            ),
        ),
    ),
    "captain_rick": AdSpot(
        spot_id="captain_rick",
        brand="Captain Rick's Discount Helicopter Tours & Tax Prep",
        category="local_flavor",
        lines=(
            Utterance(
                "ad_hardsell",
                "Hey Vice Coast! Captain Rick here! Why pay two separate guys to scare you half to death when you can get a thrilling sunset chopper ride over Palmetto Bay AND questionable itemized deductions in the same fifteen-minute flight?",
                200,
            ),
            Utterance(
                "ad_local",
                "That is right! While we bank sharply over Flamingo Flats in my gently pre-owned nineteen-eighty-four rotorcraft, my cousin Lou sits in the back seat turning your jet-ski fuel receipts into aggressive maritime research write-offs!",
                200,
            ),
            Utterance(
                "ad_fineprint",
                "Captain Rick's Helicopter Tours and Tax Prep. We dodge thunderclouds and federal audits, allegedly. Cash only. No receipts issued above four hundred feet.",
                180,
            ),
        ),
    ),
    "cryo_polygraph": AdSpot(
        spot_id="cryo_polygraph",
        brand="Vice Coast Cryo-Spa & Polygraph Lounge",
        category="local_flavor",
        lines=(
            Utterance(
                "ad_local",
                "Darling, why choose between youthful radiant skin and finding out where your husband actually was during last month's fishing tournament? Welcome to Vice Coast Cryo-Spa and Polygraph Lounge.",
                200,
            ),
            Utterance(
                "ad_corporate",
                "Step into our minus-two-hundred-degree liquid nitrogen chamber for three rejuvenating minutes, then relax in our bamboo atrium while a retired municipal detective asks your business partner about those missing marina invoices.",
                200,
            ),
            Utterance(
                "ad_fineprint",
                "Vice Coast Cryo-Spa and Polygraph Lounge. Freeze your wrinkles, melt your alibi. Couples package includes cucumber water and one pre-printed divorce attorney business card.",
                180,
            ),
        ),
    ),
    "bayside_towing": AdSpot(
        spot_id="bayside_towing",
        brand="Bayside Lightning Towing & Impound Palace",
        category="local_flavor",
        lines=(
            Utterance(
                "ad_hardsell",
                "Bayside Lightning Towing! If you parked for forty-five seconds to grab an empanada on Biscayne Row, congratulations, your sedan is already halfway to our barbed-wire resort near the airport!",
                200,
            ),
            Utterance(
                "ad_local",
                "Our championship hook-and-book drivers can lift a parallel-parked SUV in eleven seconds flat without waking the dog in the back seat. Come visit our charming impound window between two PM and two fourteen PM on alternating Thursdays!",
                200,
            ),
            Utterance(
                "ad_fineprint",
                "Bayside Lightning Towing. Exact cash only, no bills over twenty, storage fees compound every seventeen minutes. Have a magical Vice Coast day.",
                180,
            ),
        ),
    ),
    "sunburst_sunscreen": AdSpot(
        spot_id="sunburst_sunscreen",
        brand="Sunburst SPF 9000 Industrial Sunscreen",
        category="local_flavor",
        lines=(
            Utterance(
                "ad_local",
                "Ordinary beach sunscreen washes off in the Palmetto Bay surf. Not Sunburst SPF Nine Thousand! Formulated from genuine marine-grade stucco and reflective highway paint, one trowel of Sunburst blocks ultraviolet rays, cell phone reception, and unsolicited conversation.",
                200,
            ),
            Utterance(
                "ad_hardsell",
                "Simply apply with a standard drywall putty knife before heading out to Coral Beach, and stay alabaster white until mid-November! Now in Unscented Gravel and Tropical Coconut Asphalt!",
                200,
            ),
            Utterance(
                "ad_fineprint",
                "Sunburst SPF Nine Thousand. Removal requires a commercial pressure washer and a signed waiver from your dermatologist. Do not apply near open flames or HOA inspectors.",
                180,
            ),
        ),
    ),
    "palmetto_mattress": AdSpot(
        spot_id="palmetto_mattress",
        brand="Honest Sal's Totally-Not-A-Front Mattress Emporium",
        category="local_flavor",
        lines=(
            Utterance(
                "ad_hardsell",
                "Come on down to Honest Sal's Mattress Emporium! We have forty-two massive showrooms across Palmetto Bay, zero cars in the parking lot since twenty nineteen, and somehow we just opened three new flagship locations this Tuesday!",
                200,
            ),
            Utterance(
                "ad_local",
                "Do not ask how we pay thirty thousand dollars a month in strip-mall rent selling one memory-foam twin every leap year. Just stop by, lie down on a firm orthopedic king, and ignore the three guys in tracksuits counting shrink-wrapped duffel bags behind the pillow wall!",
                200,
            ),
            Utterance(
                "ad_fineprint",
                "Honest Sal's Mattress Emporium. Where every mattress is firm, every price is negotiable, and nobody saw nothing.",
                180,
            ),
        ),
    ),
}

# Fixed non-repeating ad schedule across Hours 1, 2, 3 (2 breaks x 3 spots per hour = 18 unique spots)
HOUR_AD_SCHEDULE: dict[int, dict[int, tuple[str, str, str]]] = {
    1: {
        1: ("trustsettle_wire", "mannys_bail_jetski", "aether_meetings"),
        2: ("lcg_stickynote", "sovereign_palms", "gator_volt"),
    },
    2: {
        1: ("aether_intern", "bramwell_hoa", "trustsettle_friday"),
        2: ("captain_rick", "lcg_audit", "cryo_polygraph"),
    },
    3: {
        1: ("lcg_breach", "bayside_towing", "trustsettle_pigeon"),
        2: ("sunburst_sunscreen", "aether_nightshift", "palmetto_mattress"),
    },
}


def get_commercial_break(hour_num: int, break_num: int) -> list[AdSpot]:
    """Return the 3 distinct AdSpots for the given hour and break (1 or 2)."""
    schedule_hour = ((hour_num - 1) % len(HOUR_AD_SCHEDULE)) + 1
    spot_ids = HOUR_AD_SCHEDULE[schedule_hour][break_num]
    return [AD_CATALOG[sid] for sid in spot_ids]


def render_commercial_break_utterances(hour_num: int, break_num: int) -> tuple[list[Utterance], list[str]]:
    """Return flattened Utterances and brand list for a full commercial break."""
    spots = get_commercial_break(hour_num, break_num)
    lines: list[Utterance] = [
        Utterance(
            "imaging",
            "W-VICE 560 AM, Palmetto Bay. The Voice of Vice returns right after these messages.",
            350,
        )
    ]
    brands: list[str] = []
    for idx, spot in enumerate(spots):
        brands.append(spot.brand)
        lines.extend(spot.lines)
        if idx < len(spots) - 1:
            lines.append(Utterance("imaging", "W-VICE 560 AM.", 250))
    lines.append(
        Utterance(
            "imaging",
            "You are back on W-VICE 560 AM. Never sleeps. Never apologizes.",
            300,
        )
    )
    return lines, brands
