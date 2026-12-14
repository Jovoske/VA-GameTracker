# Deliverable 7 — Forecasting & Recommendation Architecture

The forecasting layer turns detections + environment into the product's reason to exist: the **Tonight card**. Design rule from the spec — *start simple and honest, beat a fragile neural net with calibrated gradient-boosted trees, and show the model its own track record.*

## What we predict

| Output | Granularity | Used by |
|---|---|---|
| Species presence probability | per camera/stand × species × night | Tonight card, Forecast page, Map |
| Best time window | per camera/stand × species × night | Tonight card |
| Individual presence probability | per individual × night | Animal page, target alerts |
| Multi-day outlook | tonight / tomorrow / 3-day / 7-day | Forecast page |

## Model

- **Primary:** gradient-boosted trees (**LightGBM**), one model per `(camera, species)` for presence, trained on historical hourly buckets: target = "≥1 detection of species S at camera C in hour-bucket T." Predicts per-hour probability → aggregate to a nightly probability and extract the **best contiguous window**.
- **Why GBT:** robust on small/medium tabular data, handles nonlinear interactions (moon × hour, wind × season), gives feature importances that become the card's **"why."** No fragile deep net on sparse data.
- **Individuals:** sparser data → a lighter model with Bayesian smoothing toward the species model, conditioned on that individual's own sighting history and recency.

### Features (built from `env_snapshots` + detection history)

Temporal: hour-of-night, minutes-from-sunset, day-of-year/season. Lunar: illumination %, phase, moonrise/set proximity, darkness minutes. Weather: temp, pressure **and pressure trend**, wind speed/gust, **wind direction relative to stand approach geometry**, rain, cloud cover. Activity: detections at this camera over trailing 3/7/14 days, days-since-last-seen (per species and per individual).

## Calibration & trust

- Probabilities calibrated (isotonic / Platt) so "76%" means 76%.
- Every forecast is later scored against what actually happened (`forecast_outcomes`) → surfaced as **"predictions verified correct 71% of nights."** This is both honesty and a trust/marketing asset.

## Cold start (the empty state matters)

Before ~30 nights of data, the GBT is unreliable. We fall back to a **transparent heuristic** — crepuscular base rates (dawn/dusk priors) adjusted by moon illumination, darkness, and wind-safe geometry — and the Tonight card explicitly shows a **learning meter** ("14 nights of data — predictions sharpen after ~30"). We never fake precision we don't have.

## Wind-safe analysis (per stand)

Pure geometry, high value, no ML: given the forecast `wind_dir_deg` and the stand's `approach_dirs_deg` (where animals come from) and `shooting_dirs_deg`:
- Scent carried **away** from approach routes → **Favorable**.
- Scent carried **toward** likely approach → **Risky / Bad** (flag "avoid this stand tonight").
Rendered as a verdict + arrow on the Tonight card and as a per-stand layer on the Map.

## Recommendation engine (assembles the card)

For tonight, for each stand: combine presence probability + wind-safe verdict + moon/darkness + best window into a single score → **GO / MARGINAL / SKIP** with confidence, the recommended stand, two alternates, and the **3–4 driving factors** as plain text. Stands with bad wind are surfaced as "avoid." This is the literal answer to the spec's questions: *where, when, which animal, which stand, which wind, which stand to avoid.*

## Differentiating intelligence (Tier 2)

- **Multi-camera movement:** PostGIS proximity + plausible time gaps across cameras infer probable corridors ("Camera A 22:00 → B 23:15 → C 01:10 — likely same animal"), always probabilistic.
- **Correlations as sentences:** periodic analysis emits plain-language statements with strength + sample size ("Boar arrive ~40 min later within 3 days of full moon — moderate confidence") into `correlations`.
- **Pattern-break detection:** a regular individual going quiet, or a seasonal shift, raises an insight/alert.
- **Opportunity alerts:** tonight's feature vector lands in the top decile of historical success → notify ("conditions in top 10% of past successful nights").

## Nightly job

`forecast.nightly` (Celery beat): refresh feature tables → retrain/update models incrementally → write `forecasts` for tonight + horizon → score yesterday's forecasts into `forecast_outcomes` → refresh `correlations` → fire any opportunity/target/pattern-break alerts.

## Tests (third risky bit, per spec)

Forecasting gets tests on the feature builder (correct env join on `captured_at`, no leakage), the wind-safe geometry (known wind/approach combos → expected verdict), and calibration plumbing (outcomes scored correctly).

## As built (December 2026): a camera's row is a place

The providers know a camera by the device, and the fetch files its photos under the row with that id. A camera carried to another spot therefore kept its row and everything it had seen at the old one: MP14 from the waterhole, renamed PL18 and hung elsewhere (13 December), was still judged on the waterhole's animals. A row is now a place (`app/spots.py`), and an admin says on the camera's card what happened to the device:

- **Moved to a new spot** (`POST /cameras/{id}/moved`: the first day there, and a name for the old spot). The row stays the old place under that name: its photos up to that day, its stands, its spot on the map; no device, and retired, so it is out of tonight's plan. A new row gets the device, the provider's position and the photos from that day, and starts with no history. It carries the name the camera has now, wherever that was changed (PL18): only when the old spot is given that very name does the camera go back to what the provider calls it. The day is the night key (06:00 to 06:00): cameras are moved in daylight, so the night before stays whole at the old place. Forecasts for the old place on later nights are deleted; weather readings and the fetch log go with the photos.
- **Replaces an earlier camera** (`POST /cameras/{id}/replaces`: a place with no device). The camera's photos join that place's, which gets the device, keeps its name and position, and comes back into the plan; the camera's own row is gone.
- **Both in one step.** The move takes `replaced_by` in place of a name: the camera that hangs at the old spot now (MP14's replacement). The old place then carries on under that camera and its name, the moved camera keeps its own, and nothing is retired.
- **Two cameras at one spot.** If the camera has photos from when the place still had its own camera, it stood beside that one for a while, or somewhere else, and only whoever hung them knows. The server answers 409 with `code: "stood_together"` and the form asks: "Both stood at the same spot then" sends `together: true` and the photos join (one weather reading and one forecast a night, the place's own); if not, the camera is first said to have moved. It refused outright at first, which left a second waterhole camera with no way to become the waterhole's (14 December).
- Both run under the fetch's lock, so no photo is stored for a camera while its rows change, and both are refused in words when they make no sense (a day to come, no photos before the day, a name another camera has, a place that has a camera).
- `GET /cameras` says `has_device`; a place without one is listed under Retired.

## As built (December 2026): the Calendar

Under More, Calendar is each animal's year (`forecasting/seasons.py`, `api/routes_calendar.py`, `pages/Calendar.tsx`): pick an animal and its periods are lanes under the twelve months, with what the cameras saw of it month by month under them.

- **The periods** are the rut, the births, antlers cast, antlers in velvet and the acorn drop, for wild boar, red deer, roe deer, fallow deer, mouflon and ibex (`SEASONS`). They are the usual dates for Spain, the same every year, and the page says they shift a few weeks by region and year. A period over New Year (the boar's rut, 1 November to 15 January) is two bands.
- **The accent is "now"**: a period that is on today, and this month's bar. The period read first is the one on now, or else the next to start ("Starts in 9 weeks"). "On now" lists the animals the cameras see with what is on for each.
- **Linked to the cameras.** A period says how the visits inside it compare with the same cameras' other days of the last twelve months, and the months are bars against "usual": `weeks.against_usual`, the weekly chart's sum, so each camera is compared with itself and only days it was sending count. Visits are counted round the clock, as in the weekly chart: an animal's year is not only its nights. A camera needs 14 counted days outside a period or month to have a usual; a period needs 14 compared days and a month 7, and 5 expected visits. A month no camera sent photos is empty, never quiet. An animal is read off the cameras that have seen it, and when no month has a level the bars are its visits each month.
- **The young** are named under births where the photos are split by class (sow + piglets, hind + calf): the months they were on the cameras, and their visits.
- An animal hidden in Settings is not listed. One the cameras never saw still has its year, and says it has not been on the cameras.
- **Not here: hunting seasons.** Open and closed seasons are set by each region every year; the app does not know them, and a wrong date there costs more than a missing one.

## As built (December 2026): this week against the weeks before

Under the plan, Tonight draws the last seven days against the seven weeks before them (`forecasting/weeks.py`, `components/ActivityWeeks.tsx`): one bar a week against a dashed line, "usual", this week's in the accent, and the week in words above it ("32% more visits than usual. Busier than 5 of the 7 weeks before.").

- **Each camera is compared with itself.** The cameras are not the same from week to week: one went up a month ago, one sits on a feeder. A week's level is the visits its cameras had over what those same cameras usually have on that many days, their usual being their visits a day in the other seven weeks. Adding a camera, or a busy one, does not make a week look busier.
- **Every visit counts, by day and by night.** The plan reads the nights (18:00 to 06:00), because that is when a sit is; the chart is what came to the cameras, and Photos shows the day's too. Ibex photographed at 14:50 and 16:50 gave a week of "No visits" beside this week's ibex photos (13 December) until the chart counted round the clock (`model._visits_by_day`). A day is 06:00 to 06:00, the night key, so a night's visits stay in one day.
- **Only days a camera was sending count** (`camera_nights` CONFIRMED or PRESUMED_UP, which are read off all 24 hours), on both sides. A day it was out of credits, switched off, not yet put up, or with photos still unchecked is left out, never counted as a quiet day.
- **A camera needs 7 counted days in its other weeks** to have a usual. Until then its visits show in the week's count and it is named as too new to compare.
- **No level off a handful**: under 4 compared camera-days in the week, or under 5 visits expected, the week has no level and says why.
- **Only the cameras that have seen the animals are counted.** With the plan narrowed to ibex, the twelve cameras that never had one say nothing about ibex; the chart is the one camera that has.
- **The chart is always drawn.** When no week has a level (a rare animal: three ibex in eight weeks), the same bars are the visits themselves, with no "usual" line: "3 visits. Visits in 2 of the 7 weeks before." A week no camera sent photos has no bar; a week with none has a tick. Only photos from a single week are words alone.
- It follows the animals picked at the top, like the plan. A tap on a week gives its dates, visits, cameras and counted days; "Week by week" is the same as a table.
- Insights' "Last 7 nights" is a different question (why this week moved: all cameras pooled, against the four weeks before, with the weather), so its percentage can differ from this one.

## As built (December 2026): Tonight is about now

On 12 December MP14-waterhole was "Best odds" for red deer on "seen 75 of 133 nights", ten days after its last deer: the odds were the rate over the whole year, and the week's silence cost nothing because only one of its last seven nights counted as watched ("Going on its history"). A waterhole that was busy all summer stayed the headline into winter.

- **Judged on the last 14 nights.** A camera's odds are the nights its animal came out of the nights it was watching among the last 14 that are over (`model.LATELY_NIGHTS`): 7 of 14 or more is Best odds, 3 to 6 Worth a look, fewer Quiet. No nudge and no year in the number. The card accounts for every one of the fourteen in plain words: "Red deer seen on 11 of the last 14 nights at this camera. 3 nights are not counted: the camera sent no photos." (or "its photos are still being checked"). It never says "watched": a hunter asked what that meant. A night counts when the camera sent a photo of anything, or was silent for at most two nights between photos (`exposure.py`). The rows say the same, short: "Seen on 4 of the last 14 nights (8 not counted)".
- **Fewer than 7 watched of the 14 is "Not enough data"** (`MIN_LATELY_WATCHED`), whatever the year says. Such cameras rank after every camera that can be judged, by the nights they did see the animal lately, never by a rate off two nights. A camera out of credits for three days is still judged on the eleven nights before.
- **The animal named is the one coming now**: the species seen on most of the last 14 nights, then by the year. A species seen here before but not lately is still named, at none of the last 14, so the camera is listed as Quiet, not dropped.
- **The year is beside the ranking, never in it.** "Most visited overall" lists up to five cameras by their rate over every watched night of the year (15 or more), a camera that is not sending included: what each place is usually like. The why compares the two: "Seen less often lately than usual. Overall: 75 of 133 nights." (a difference of 15 points or more; else "about as often").
- **Seen here and the classes** count the visits of those same last nights, so they are what has been coming lately and add up to the card's count. Best hours still read the year, the recent weeks counting most.
- A plan kept on the phone from before this has its counts over the year and says them as it did (`lately_nights` is what tells the two apart).

## As built (September 2026, plan items 9–11)

The ranking and the recency nudge below are as they were in September; December's section above replaces them.

The design above is where this started; what Tonight, the alerts and Insights actually do now:

- **Nights, not dates.** Every count uses the night key (18:00 → 06:00, keyed by the evening; `exposure.night_expr`, `exposure.current_night`). A boar at 23:40 and again at 00:20 is one night. "Recent" is the last 7 nights that are over, never the one under way.
- **Only watched nights count.** "Seen X of Y nights" divides by the nights the camera was demonstrably watching (`camera_nights` CONFIRMED or PRESUMED_UP). A night the AI hasn't checked, or one the camera was out of credits or dead, is left out and named in the footnote for that camera ("7 nights at Cerro left out: photos not checked yet"). Only a gap of at most two frameless nights between nights with frames is presumed watched; a longer silence is unknown.
- **Visits, not photos.** Presence, the classes on the card ("Sow + piglets · 12 visits"), the alerts and Insights count visits (`visits.visit_rows`: frames of one species less than 30 minutes apart are one arrival). Each visit is of one class (`visits.class_visits`): the most telling label among its frames (sexed or grouped over the plain species), then the one most frames carry, so the classes of an animal add up to its visits on Tonight, the map and Insights. The plain species is called by its name in Settings, as its tiles are, so an admin's rename reaches the classes and the Insights photos behind them. Photo counts sit behind "Show the numbers".
- **Ranking.** Cameras that can be judged (15+ watched nights) rank first; "Not enough data" is the headline only when no camera can be judged. A camera with no photo for over 7 days is left out of the ranking and listed as such. An admin can **Retire** a camera (Cameras → Details); a retired camera is out of the plan, the alerts, Insights, the exposure rebuild and the track record, and its photos stay.
- **The recency nudge** (+0.10 when the animal came on 4+ of the last 7 nights, −0.15 when it came on none) applies only when the camera is sending and at least 4 of those 7 nights were watched.
- **Hidden stays hidden.** One predicate (`api/visibility.VISIBLE_SIGHTING`, and `visits.CHECKED_ANIMAL` for visits) is on every forecast, alert, insight, pattern, scoring and push query: a species hidden in Settings, or a photo marked "nothing in it", never counts. Marking a photo recounts that camera's nights and grades an already-graded night again.
- **Track record per verdict.** Claims are matched to cameras by id and graded on 18:00–06:00 of their night (from the moment the claim was made, if later). What shows is what the hunter read, per camera claim: "When it called a camera Best odds, animals came there 7 of 9 times" (with four cameras, 14 nights are 56 claims), after 14 scored nights and 5 claims of that verdict; "Not enough data" is not graded. Whether the odds beat each camera's own usual rate is said after 30 nights.
- **Weather and moon: no finding unless it beats chance.** The series is visits per watching camera on watched nights only. Each condition's high third is compared with its low third (the middle bar is shown, never tested), on each night's visits less the average of the moon cycle of dates around it, so a season that drifts (boar building up on the acorns, nights lengthening) is not "more wild boar on long nights". A difference is only stated when it is bigger than 95% of the biggest differences seen in 200 week-block shuffles of the same season, across all conditions and animals, and points the way the bars do; it is worded from the two ends that were tested ("More wild boar on a dark moon than on a bright moon."). Everything else is "Could be chance" behind the fold. When the thirds tie (a dry autumn: two nights in three read 0 mm) the nights at the common reading are compared with the rest (dry against wet); with too few of those it says "Too few wet nights to compare". The weather history is never a long wait: nights fetched before are served at once and the rest fetched in the background; only a first visit waits, 6 seconds at most. A failed fetch is retried after 10 minutes and said as "Weather history unavailable right now".
- **Alerts** never work the plan out again; the plan's own "Cameras not sending" card carries the offline/out-of-credits/silent cameras and those whose photos are not coming in, the line above the plan names a login that stopped, and /alerts adds only what neither can say (a flat battery on a camera still sending, sightings in visits, a usually-busy camera quiet on its last watched nights, by the Changed line's own rule, `changes.quiet_cameras`: at least one visit on a usual watched night and none on the last three, so Tonight can't say "Nothing changed" beside "Puente quiet").

## As built (September 2026, plan items 7 and 8)

- **One wind verdict** (`forecasting/conditions.wind_verdict`). Tonight, a reservation, Sit mode (`GET /stands/{id}/wind`), Stands and the map all judge a stand with the bedding and thermals model (`bedding.stand_wind_report`): scent against the drawn bedding, and on a calm evening against the slope's cold-air drainage. A stand off the map or with no bedding drawn falls back to its approach arcs if it has any; otherwise it says what can't be judged ("No bedding drawn yet…"), and a missing forecast reads "No wind forecast tonight", never calm. Tonight judges the stand linked to its top camera, or the nearest placed stand within 500 m, and names it.
- **Judged at sit time.** The wind, the thermals, the scent-safe shading and the moon are for 45 minutes after tonight's sunset, or for now once that has passed, until 06:00 (`conditions.sit_time`). From 06:00 "tonight" is the coming evening, so a plan, the map or a reservation made at 07:00 is judged for this evening's sit, never for the dawn air; a dawn sit still on after 06:00 asks for the air now (`GET /stands/{id}/wind?sit=<id>`). Every verdict carries that time (`at_local`, "for 20:41"), said only under a call (not under "Not on the map yet" or "No bedding drawn yet"), and a reservation keeps it (`sits.wind_at`), so Sit mode and Stands say "when you reserved at 17:05, for 20:41". A sit also carries its sunset and sunrise, so Sit mode shows them with no signal. "Tonight" is the night key: at 00:30 it is the night under way, and sunrise and sunset are compared as instants on the estate's calendar day, so the dark before dawn drains downhill.
- **Fresh forecast.** A forecast day is fetched again after 30 minutes; if Open-Meteo doesn't answer, the last good copy is served, marked stale with when it was fetched, and nobody waits on it again for 10 minutes. The pause is per service (the archive for old photos, the forecast for tonight), and a refusal (4xx) pauses only the day asked for. One fetch at a time: the others serve the copy there is, called stale only if the last try failed. 5 s timeout (3 s to connect), hours matched as instants (`timeformat=unixtime`, so 25 Oct has two 02:00 hours). The forecast is fetched with the request's database transaction ended, so a hanging Open-Meteo never holds a pooled connection.
- **Scent cone against the outline.** The cone is tested against the bedding's edges exactly (`geo.cone_reaches_polygon`), and distances are to the nearest edge, not the nearest corner. The scent-safe shading uses the same plume as the stand verdicts, each drainage square with its own slope.
- **Best hours follow sunset.** Each visit is placed by its minutes after its own night's sunset (quarter-hour steps, the last three weeks counting double the three before), the best three hours are found in that frame (starts somebody can sit, the visits centred when several starts hold them all), and put back on the clock with tonight's sunset, to the quarter hour: "Best hours 19:45 to 22:45, from 15 min before sunset". Animals never seen at an hour somebody can sit get no best hours, and the why says so. Insights' "busiest between" moves each visit the same way (evening ones by sunset, morning ones by sunrise), so its hours are tonight's too. Tonight and Sit mode show "Sunset 19:56". The dark exit is placed the same way, in visits, from 3 h after sunset. No legal-light rule is applied (owner decision).
- **Suntek clocks.** The mail receiver records the mail server's receipt time (INTERNALDATE); the importer puts right a capture time a whole 1–2 hours after the receipt (a camera that missed the clock change), says so on the camera card, and files anything else impossible at its receipt time. A camera known to be fast has a photo stamped more than 2 minutes after its receipt (a late upload) put right by its known hours, and the card's warning goes only after three photos in a row arrive on time (up to 5 minutes after they were taken, or stamped at most 2 minutes after arriving: a clock set right by hand, a little fast). Each photo keeps its receipt time (`images.received_at`), and the Cameras page says how long a camera's photos take to arrive (the median of its last 50): an hour there is a clock running an hour slow, which the import can't tell from a slow upload.

## As built (September 2026, feature 22)

- **The wind hour by hour** (`forecasting/wind_week.py`, `GET /forecast/wind-week`, `?stand=<id>` for one). Every stand is judged at every hour from 17:00 to 24:00, tonight and the next six evenings, with the one wind verdict above (`conditions.wind_verdict`): the same bedding, slope drainage and scent cone, so the hour of tonight's sit on the strip says what Stands, the map and Sit mode say. The week's forecast is one Open-Meteo call (`weather.forecast_hours`), kept in the same day copies `weather_at` reads, so Tonight's wind at the sit and its hour on the strip are the same forecast.
- **One line up front.** "Right wind for Charca: tonight 19–21 h, Thu, Sat": tonight's right hours still to come (the hour under way counts), two runs at most: the runs a sit fits in (two hours or more) first, the longest of them, then a single hour if there is room, in time order, so right at 17, 19 and 21–23 reads "tonight 17 h and 21–23 h"; then the evenings with at least two right hours in a row. A copy kept on the phone rebuilds tonight's part from the hours not yet over (`src/windline.ts`, the same rule), so it never offers an hour that has passed. Right is the verdict "clean"; too light to call is not right. A stand that can't be judged says why instead ("isn't on the map yet", "No bedding drawn yet"), and no forecast reads "No wind forecast for the week yet", never calm. After midnight the week starts at the coming evening.
- **Kept for the hour.** 56 verdicts a stand is real work, so an answer is kept until the hour turns, and made again sooner only when what it rests on changes: a stand moved or its arcs set, bedding drawn or redrawn, the hill shape loaded, a newer forecast. Each stand also carries `tonight`, its verdict at the sit, worked out on every call: Stands reads both from this one call.
- **On screen.** Stands shows tonight's wind and the week's line on every card, in room kept from the first paint, with the hours behind "Wind hour by hour": a row an evening, a column an hour, ✓ right, ✗ wrong, ~ too light to call, where the wind comes from under each (eight compass points, 12 px or more), the hours gone greyed; a tap on an evening puts its speeds in km/h under it, hour by hour, since a phone has no hover. A stand that can't be judged, or a week with no forecast, says why once (the week's line, not tonight's short line over it), and its fold says what to do ("Place it on the map…") instead of a grid of hours it can't judge. Tonight shows the line for the stand its wind line names, with the hours behind "Hour by hour". The phone keeps the last copy for no signal (and the service worker does too), with its age ("No signal. Checked 5 h ago." on Tonight); a copy from an earlier night is dropped, and once the asking is over a stand with nothing to show reads "No signal. Wind not known yet.", never "Checking the wind…" for ever. Sit mode opens on the verdict Stands just showed (the week's copy), the map's, or its own, whichever is newest.
