# Research basis of the reflection design

This document lists each step and rule of the reflection, the research it draws on, and what the app logs about it. The agent's prompt ([prompts/v0.9/system.md](../prompts/v0.9/system.md)) states the rules in plain words. Under each part, the code that enforces it is named.

† marks sources summarized from secondary reviews.

## 1. Order: their own account before any data

| What the app does | Why |
|---|---|
| The person sketches the moment and describes it before any body data is shown. The reason given for suggesting a moment cannot mention heart rate, ratings or numbers (`BEFORE_SKETCH_FORBIDDEN`, `src/core/pickAgent.ts`) | An early account made without outside influence protects memory against later misleading information (Gabbert et al., 2012). Information met after an event can become part of what people remember (misinformation effect; Loftus, 2005). Physiological feedback in particular can steer how people judge their own reactions (Valins, 1966†), although later work attributes part of that effect to demand (Beck et al., 1988†). |
| The agent offers data only as a question, and the person has the last word | Same reasons. |

## 2. Accuracy: drawing vs the body record (`src/core/accuracy.ts`)

The comparison is broken into parts, because memory distorts each part differently:

| Part | Why it is separate |
|---|---|
| **Shape** (correlation over time) | Scale-free: the person draws on their own scale and the body curve is scaled to their own recording, so shape is the fairest single measure. |
| **Peak** (when, how high) and **end** | Retrospective judgments of an experience lean on its most intense point and its end (peak-end rule; Kahneman et al., 1993). These are the parts people tend to get right. |
| **How long it was intense** (share of the moment in the upper half of each curve) | Memory tends to neglect how long an experience lasted (duration neglect; Fredrickson & Kahneman, 1993). So this, and the middle of the moment, is where gaps are expected, and where the agent is told to look. |
| **Moving** (movement ≥ 1.5 SD above their resting baseline) | Heart rate rises with physical movement. A gap there is not a memory error, so the first stretch the agent asks about skips it (`withFocus`), and the agent is told not to treat it as one. |

Logged: `accuracy_before`, `accuracy_after`, and `accuracy_change` (per part, + = the redraw moved toward the record). This shows whether reflection improves the parts memory is known to lose (duration) more than the parts it keeps (peak, end).

The written description is checked separately. Its claims are extracted and compared with the records (`claims_before/after`), and its detail is scored with the Autobiographical Interview categories (Levine et al., 2002).

## 3. Granularity: cues during the conversation (`src/core/cues.ts`)

**The cue ladder.** When the person's reply suggests they are stuck (`stuckSignal`: "don't remember", "not sure", one-word or vague replies), the next reply gets a cue, one rung at a time, starting with the least suggestive:

| Rung | What the agent does | Basis |
|---|---|---|
| 1. invite | Repeats something they said and asks for more ("You mentioned the waiting…") | Open invitations, including ones that reuse the person's own words, produce more accurate detail than direct or option questions (NICHD protocol; Lamb et al., 2007). The Cognitive Interview follows the same principle (Fisher & Geiselman, 1992). |
| 2. context | Helps them picture being there through what was happening just before (`get_moment_context`) | Cues work when they match how the event was encoded (encoding specificity; Tulving & Thomson, 1973), and mentally reinstating the context helps (Smith & Vela, 2001). "What" is the strongest single cue and "when" the weakest (Burt, 1992). Several cues together work better than one (Wagenaar, 1986). So cues name what was happening, not the clock time. |
| 3. body | One minute from the body record, anchored to what was happening, asked as a question | Concrete, but the most suggestive cue, so it comes late (§1). |
| 4. senses | Asks what they could see or hear | Images from one's own perspective cue recollection, but they support "remembering" and "knowing" differently (Sellen et al., 2007; Chow & Rissman, 2017†). The agent asks what they remember beyond what is shown. |
| stop | No more cues; not remembering is fine | Pressing people to answer what they don't remember produces made-up details they later come to believe (forced confabulation; Ackil & Zaragoza, 1998). |

Logged: each agent turn's cue (rung and reason), and each participant turn's detail count.

**How the agent asks** (prompt rules):

- **One question per reply, about one specific thing, moving around the moment.** The Cognitive Interview's gains in correct detail come with a small rise in errors (Memon et al., 2010), so specific questions stay open. Repeatedly going over one part of a memory can make related parts harder to recall (retrieval-induced forgetting; Anderson et al., 1994).
- **"What" and "how", not "why".** Concrete processing of an experience is constructive, while abstract "why" processing of a negative one tends toward rumination (Watkins, 2008). If meaning comes up, a distanced view ("looking back at it from here") lets people reflect without getting pulled back in (Kross & Ayduk, 2011).
- **Feeling words.** Telling finer emotions apart (emotional granularity) goes with better emotion regulation (Barrett et al., 2001; Kashdan et al., 2015), and putting feelings into words dampens their intensity (affect labeling; Lieberman et al., 2007). But a label can change how something is remembered: verbal labels distorted people's later reproductions of drawings (Carmichael et al., 1932). So the agent offers words only when the person's own answer stays broad, gives two or three options plus "or something else?", never states a feeling as fact, and never repeats its own words back as theirs.

## 4. Earlier moments and patterns

Linking a moment to earlier ones can work both ways:

- **It can constrain memory.** People reconstruct their past to fit what they believe about themselves (implicit theories of stability and change; Ross, 1989), schemas reshape what is recalled (Bartlett, 1932), and labels distort memory (Carmichael et al., 1932). Thinking about the reasons for one's feelings can itself change them (Wilson et al., 1993†). People also see patterns that aren't there (illusory correlation; Chapman & Chapman, 1967).
- **It can build self-knowledge.** Linking events to each other and to the self (autobiographical reasoning; Habermas & Bluck, 2000) is how people build a life story. People remember words they generate themselves better than words they are given (generation effect; Slamecka & Graf, 1978). Introspection alone is a weak route to self-knowledge (Wilson & Dunn, 2004†), which argues for checking against records.

How the design handles this:

- **One earlier moment** (`get_precedent`): a moment from an earlier film is offered for comparison at most once, after the person has described the current one, as a question about whether this time was the same or different. Each session draws a similar, a contrasting or no earlier moment (`precedent_mode`).
- **Patterns** (`get_patterns`) come near the end, as hunches with their exceptions. The person names a pattern in their own words (`record_pattern_name`), and the agent never suggests a name. Patterns need several earlier films to be found.
- **The user model** (`memory-palace/agent/usermodel.py`) holds the agent's notes on how the person remembers. Each note is a hunch with its evidence, and the person's own words count more than agreement with the agent. The agent may raise a hunch once, as a question, and never tells the person what they are like.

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
- Watkins, E. R. (2008). Constructive and unconstructive repetitive thought. *Psychological Bulletin, 134*(2).
- Wilson, T. D., & Dunn, E. W. (2004). Self-knowledge: its limits, value, and potential for improvement. *Annual Review of Psychology, 55*. †
- Wilson, T. D., Lisle, D. J., Schooler, J. W., Hodges, S. D., Klaaren, K. J., & LaFleur, S. J. (1993). Introspecting about reasons can reduce post-choice satisfaction. *PSPB, 19*(3). †
