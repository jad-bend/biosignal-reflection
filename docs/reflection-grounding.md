# What the reflection tools are based on

Each tool and rule in the reflection, the research behind it, and what we log to check whether it works here. The guide's prompt (`prompts/v0.6/system.md`) states these rules in plain words; the code that enforces them is named under each part.

The references are listed at the end. Check the original papers before citing them in the write-up; the ones marked † I have only checked against secondary sources.

## 1. Order: their own account before any data

| What we do | Why |
|---|---|
| Remember step: they list the day's events before anything is shown | An early, uninfluenced account protects memory against later misleading information (Gabbert et al., 2012). |
| Draw and write the blurb before the body record is revealed; nothing about body or ratings in the pick reason (`BEFORE_SKETCH_FORBIDDEN`) | Information people meet after an event can become part of what they remember (misinformation effect; Loftus, 2005). Physiological feedback in particular can steer how people judge their own reactions (Valins, 1966†; later work attributes part of that effect to demand, Beck et al., 1988†). |
| The guide only offers data as a question, and the person has the last word | Same reasons. |

## 2. Accuracy: drawing vs the body record (`src/core/accuracy.ts`)

The comparison is broken into parts, because memory distorts each part differently:

| Part | Why it is separate |
|---|---|
| **Shape** (correlation over time) | Scale-free: the person draws on their own scale and the body curve is scaled to their day, so shape is the fairest single measure. |
| **Peak** (when, how high) and **end** | Retrospective judgments of an experience lean on its most intense point and its end (peak-end rule; Kahneman et al., 1993). These are the parts people tend to get right. |
| **How long it was intense** (share of the moment in the upper half of each curve) | Memory tends to neglect how long an experience lasted (duration neglect; Fredrickson & Kahneman, 1993). So this, and the middle of the moment, is where we expect gaps, and where the guide is told to look. |
| **Moving** (movement ≥ 1.5 SD above their resting baseline) | Heart rate rises with physical movement. A gap there is not a memory error, so the first stretch the guide opens on skips it (`withFocus`), and the guide is told not to treat it as one. |

Logged: `accuracy_before`, `accuracy_after`, and `accuracy_change` (per part, + = the redraw moved toward the record). This lets us ask whether the conversation improves the parts memory is known to lose (duration) more than the parts it keeps (peak, end).

The blurb is checked separately: claims extracted and compared with the records (`claims_before/after`), and detail scored with the Autobiographical Interview categories (Levine et al., 2002).

## 3. Granularity: cues through the conversation (`src/core/cues.ts`)

**The cue ladder.** When the person's reply suggests they're stuck (`stuckSignal`: "don't remember", "not sure", one-word or vague replies), the next reply gets a cue nudge, one rung at a time, least suggestive first:

| Rung | What the guide does | Basis |
|---|---|---|
| 1. invite | Repeats something they said and asks for more ("You mentioned the waiting…") | Open invitations, including ones that reuse the person's own words, produce more accurate detail than direct or option questions (NICHD protocol; Lamb et al., 2007). Same principle in the Cognitive Interview (Fisher & Geiselman, 1992). |
| 2. context | Helps them picture being there through what they were doing just before, and where (`get_moment_context`) | Cues work when they match how the event was encoded (encoding specificity; Tulving & Thomson, 1973); mentally reinstating the context helps (Smith & Vela, 2001). A "what" cue is the strongest single cue and "when" helps least (Burt, 1992); several cues together beat one (Wagenaar, 1986). So cues are named by what was happening, not by the clock. |
| 3. body | One minute from the record, anchored to what was happening, as a question | Concrete, but the most suggestive cue, so it comes late (§1). |
| 4. senses | What they could see or hear; glasses footage when available (`get_egocentric_context`) | Own-perspective images cue recollection, but they support "remembering" and "knowing" differently (Sellen et al., 2007; Chow & Rissman, 2017†). The guide asks what they remember *beyond* the image. |
| stop | No more cues; not remembering is fine | Pressing people to answer what they don't remember produces made-up details they later come to believe (forced confabulation; Ackil & Zaragoza, 1998). |

Logged: each agent turn's `cue` (rung and why) and each user turn's `details` (detail count). Analysis: did the reply after a cue have more internal detail than the one before it, per rung?

**How the guide asks** (prompt rules):

- **One specific thing at a time; move around the moment.** The Cognitive Interview's gains in correct detail come with a small rise in errors (Memon et al., 2010), so specific questions should stay open. Repeatedly going over one part of a memory can make related parts harder to recall (retrieval-induced forgetting; Anderson et al., 1994). Once before the end: "anything else, even small things" (the CI's "report everything").
- **"What" and "how", not "why".** Concrete processing of an experience is constructive; abstract "why" processing of a negative one tends toward rumination (Watkins, 2008). If meaning comes up, a distanced view ("looking back at it from here") lets people reflect without getting pulled back in (Kross & Ayduk, 2011).
- **Feeling words.** Telling apart finer emotions (emotional granularity) goes with better regulation (Barrett et al., 2001; Kashdan et al., 2015), and putting feelings into words dampens their intensity (affect labeling; Lieberman et al., 2007). But a label can change how something is remembered: verbal labels distorted people's later reproductions of drawings (Carmichael et al., 1932). So the guide offers two or three words *plus "or something else"*, never states a feeling as fact, and never repeats its own words back as theirs.
- **Validation first.** The validation moves follow Linehan's (1997) levels (accurate reflection, saying what's unspoken, making sense of it, normalizing, being genuine). The ratio of reflections to questions follows motivational interviewing practice (Miller & Rollnick, 2013).

## 4. Earlier moments and patterns: the research question

The tension we're testing has a basis on both sides:

- **They could constrain.** People reconstruct their past to fit what they believe about themselves (implicit theories of stability and change; Ross, 1989), schemas reshape what is recalled (Bartlett, 1932), and labels distort memory (Carmichael et al., 1932). Thinking about the reasons for one's feelings can itself change them (Wilson et al., 1993†). People also see patterns that aren't there (illusory correlation; Chapman & Chapman, 1967), and our own eval found context patterns barely predict a held-out day.
- **They could build self-knowledge.** Linking events to each other and to the self (autobiographical reasoning; Habermas & Bluck, 2000) is how people build a life story. Words people generate themselves are remembered better than words they're given (generation effect; Slamecka & Graf, 1978). Introspection alone is a weak route to self-knowledge (Wilson & Dunn, 2004†), which is an argument for checking against records.

What the design does about it:

- Patterns come near the end, after they've described this moment, as hunches with their exceptions. They name the pattern themselves (`record_pattern_name`), and the guide never suggests a name.
- The earlier moment is the manipulation (similar / contrasting / none), so the pull can be measured rather than assumed.
- The key test is moments that **break** a pattern (`pattern_fit`): if patterns constrain, the redraw and rewrite of a breaking moment should drift toward the pattern (`accuracy_change` gets worse, or the rewrite echoes the pattern). If they help, people should notice the break.

## 5. Not built yet, but grounded

- **Reflection depth**: code the conversation and rewrite with Fleck & Fitzpatrick's (2010) levels: R0 description, R1 reflective description, R2 dialogic (weighing explanations), R3 transformative, R4 critical. This could become one model call next to the detail score.
- **Remember vs know**: when glasses footage is used, ask whether they *remember* a detail or only *see* it (Sellen et al., 2007).
- **End-of-day ratings drift**: negative feelings fade faster than positive ones (fading affect bias; Walker et al., 2003). The pattern measure `recall_feeling` likely picks this up, and should be read against it.

## References

- Ackil, J. K., & Zaragoza, M. S. (1998). Memorial consequences of forced confabulation. *Developmental Psychology, 34*(6).
- Anderson, M. C., Bjork, R. A., & Bjork, E. L. (1994). Remembering can cause forgetting. *JEP: Learning, Memory, and Cognition, 20*(5).
- Barrett, L. F., Gross, J., Christensen, T. C., & Benvenuto, M. (2001). Knowing what you're feeling and knowing what to do about it. *Cognition & Emotion, 15*(6).
- Bartlett, F. C. (1932). *Remembering*. Cambridge University Press.
- Beck, R., et al. (1988). False physiological feedback and emotion: experimenter demand and salience effects. †
- Burt, C. D. B. (1992). Retrieval characteristics of autobiographical memories: event and date information. *Applied Cognitive Psychology, 6*(5).
- Carmichael, L., Hogan, H. P., & Walter, A. A. (1932). An experimental study of the effect of language on the reproduction of visually perceived form. *JEP, 15*(1).
- Chapman, L. J., & Chapman, J. P. (1967). Genesis of popular but erroneous psychodiagnostic observations. *J. Abnormal Psychology, 72*(3).
- Chow, T. E., & Rissman, J. (2017). Neurocognitive mechanisms of real-world autobiographical memory retrieval: insights from studies using wearable camera technology. *Annals of the NYAS*. †
- Fisher, R. P., & Geiselman, R. E. (1992). *Memory-Enhancing Techniques for Investigative Interviewing: The Cognitive Interview*.
- Fleck, R., & Fitzpatrick, G. (2010). Reflecting on reflection: framing a design landscape. *OZCHI 2010*.
- Fredrickson, B. L., & Kahneman, D. (1993). Duration neglect in retrospective evaluations of affective episodes. *JPSP, 65*(1).
- Gabbert, F., Hope, L., Fisher, R. P., & Jamieson, K. (2012). Protecting against misleading post-event information with a Self-Administered Interview. *Applied Cognitive Psychology, 26*(4).
- Habermas, T., & Bluck, S. (2000). Getting a life: the emergence of the life story in adolescence. *Psychological Bulletin, 126*(5).
- Kahneman, D., Fredrickson, B. L., Schreiber, C. A., & Redelmeier, D. A. (1993). When more pain is preferred to less: adding a better end. *Psychological Science, 4*(6).
- Kashdan, T. B., Barrett, L. F., & McKnight, P. E. (2015). Unpacking emotion differentiation. *Current Directions in Psychological Science, 24*(1).
- Kross, E., & Ayduk, O. (2011). Making meaning out of negative experiences by self-distancing. *Current Directions in Psychological Science, 20*(3).
- Lamb, M. E., Orbach, Y., Hershkowitz, I., Esplin, P. W., & Horowitz, D. (2007). A structured forensic interview protocol improves the quality and informativeness of investigative interviews with children. *Child Abuse & Neglect, 31*.
- Levine, B., Svoboda, E., Hay, J. F., Winocur, G., & Moscovitch, M. (2002). Aging and autobiographical memory: dissociating episodic from semantic retrieval. *Psychology and Aging, 17*(4).
- Lieberman, M. D., et al. (2007). Putting feelings into words: affect labeling disrupts amygdala activity. *Psychological Science, 18*(5).
- Linehan, M. M. (1997). Validation and psychotherapy. In *Empathy Reconsidered*. APA.
- Loftus, E. F. (2005). Planting misinformation in the human mind: a 30-year investigation of the malleability of memory. *Learning & Memory, 12*(4).
- Memon, A., Meissner, C. A., & Fraser, J. (2010). The Cognitive Interview: a meta-analytic review and study space analysis of the past 25 years. *Psychology, Public Policy, and Law, 16*(4).
- Miller, W. R., & Rollnick, S. (2013). *Motivational Interviewing* (3rd ed.).
- Ross, M. (1989). Relation of implicit theories to the construction of personal histories. *Psychological Review, 96*(2).
- Sellen, A. J., Fogg, A., Aitken, M., Hodges, S., Rother, C., & Wood, K. (2007). Do life-logging technologies support memory for the past? An experimental study using SenseCam. *CHI 2007*.
- Slamecka, N. J., & Graf, P. (1978). The generation effect. *JEP: Human Learning and Memory, 4*(6).
- Smith, S. M., & Vela, E. (2001). Environmental context-dependent memory: a review and meta-analysis. *Psychonomic Bulletin & Review, 8*(2).
- Tulving, E., & Thomson, D. M. (1973). Encoding specificity and retrieval processes in episodic memory. *Psychological Review, 80*(5).
- Valins, S. (1966). Cognitive effects of false heart-rate feedback. *JPSP, 4*(4). †
- Wagenaar, W. A. (1986). My memory: a study of autobiographical memory over six years. *Cognitive Psychology, 18*(2).
- Walker, W. R., Skowronski, J. J., & Thompson, C. P. (2003). Life is pleasant—and memory helps to keep it that way! *Review of General Psychology, 7*(2).
- Watkins, E. R. (2008). Constructive and unconstructive repetitive thought. *Psychological Bulletin, 134*(2).
- Wilson, T. D., & Dunn, E. W. (2004). Self-knowledge: its limits, value, and potential for improvement. *Annual Review of Psychology, 55*. †
- Wilson, T. D., Lisle, D. J., Schooler, J. W., Hodges, S. D., Klaaren, K. J., & LaFleur, S. J. (1993). Introspecting about reasons can reduce post-choice satisfaction. *PSPB, 19*(3). †
