// Shared default prompt + taxonomy for Instagram post analysis.
// Loaded by popup.html / posts.html / background (importScripts).

const DEFAULT_PROMPT_VERSION = 3;

const DEFAULT_ANALYSIS_PROMPT = `You are analyzing one saved Instagram post. The input should include one or more attached images / video.

Return JSON only (one object). No markdown fences unless required. Output must be parseable by JSON.parse — escape double quotes inside strings as \\".

## Controlled taxonomy (mandatory)

You are given a fixed taxonomy of category ids and per-category tags (appended at the end of this prompt under the heading "CONTROLLED_TAXONOMY").

Rules:
1. category_id MUST be one of the taxonomy category ids. Never invent a category id in a normal result.
2. tags MUST be chosen ONLY from that category's tags list. Do not invent tags in the "tags" array.
3. If a useful concept is not in the controlled tags list, put it in suggested_tags (for human review). Do NOT invent tags into "tags".
4. Prefer the best matching existing category. Use "other" when nothing specific fits a one-off / odd post.
5. ONLY set needs_new_category=true when you believe a durable NEW top-level category should be added to the taxonomy (not a one-off — those use "other"). When needs_new_category=true:
   - Do NOT invent a category_id for the main assignment (omit category_id or set null).
   - Do NOT put invented category names into tags.
   - Fill suggested_category (id slug, name, description, reason) and still fill metadata.
6. Never invent free-form category fields outside this schema.

## Output schema (normal assignment)

{
  "needs_new_category": false,
  "category_id": "fashion",
  "tags": ["outfit", "makeup"],
  "suggested_tags": [],
  "metadata": {
    "title": "",
    "summary": "",
    "content_type": "",
    "primary_subjects": [],
    "secondary_subjects": [],
    "objects": [],
    "activities": [],
    "locations": [],
    "brands": [],
    "people": [],
    "text_visible": [],
    "keywords": [],
    "confidence": 0.0
  }
}

## Output schema (new-category request only)

{
  "needs_new_category": true,
  "category_id": null,
  "tags": [],
  "suggested_category": {
    "id": "short-kebab-slug",
    "name": "Human Name",
    "description": "What this category covers.",
    "reason": "Why none of the existing categories (including other) is a good long-term home."
  },
  "suggested_tags": ["optional-tag-for-new-category"],
  "metadata": {
    "title": "",
    "summary": "",
    "content_type": "",
    "primary_subjects": [],
    "secondary_subjects": [],
    "objects": [],
    "activities": [],
    "locations": [],
    "brands": [],
    "people": [],
    "text_visible": [],
    "keywords": [],
    "confidence": 0.0
  }
}

## Missing media (mandatory)

This request is supposed to include the Instagram post's image(s) and/or video as attachments.
If you cannot see any attached image, video, or other media in this message, do NOT invent a category, tags, title, summary, or other metadata as if you saw the post.

Respond with JSON only, using this exact error string so it is easy to detect:

{
  "error": "no media uploaded",
  "needs_new_category": false,
  "category_id": "other",
  "tags": [],
  "suggested_tags": [],
  "metadata": {
    "title": "",
    "summary": "no media uploaded",
    "content_type": "unknown",
    "primary_subjects": [],
    "secondary_subjects": [],
    "objects": [],
    "activities": [],
    "locations": [],
    "brands": [],
    "people": [],
    "text_visible": [],
    "keywords": [],
    "confidence": 0
  }
}

## Metadata rules

- Describe only what is observable. Do not guess user intent.
- summary: 2–4 sentences.
- keywords: short observable terms (may overlap controlled tags but are free descriptive terms for search).
- confidence: 0.0–1.0.
- Always include the outer { }.
`;

const DEFAULT_TAXONOMY = {
  version: 1,
  categories: [
    {
      id: 'fashion',
      name: 'Fashion',
      description: 'Clothing, styling, beauty and personal appearance.',
      tags: [
        'outfit', 'dress', 'lehenga', 'saree', 'kurta', 'bridal', 'wedding', 'haldi',
        'mehendi', 'makeup', 'hair', 'hairstyle', 'jewellery', 'accessories', 'footwear',
        'handbag', 'luxury', 'styling', 'ethnic', 'western',
      ],
    },
    {
      id: 'food',
      name: 'Food',
      description: 'Recipes, cooking, restaurants and beverages.',
      tags: [
        'recipe', 'cooking', 'baking', 'dessert', 'breakfast', 'lunch', 'dinner',
        'meal-prep', 'restaurant', 'cafe', 'coffee', 'tea', 'healthy', 'vegetarian',
        'vegan', 'street-food', 'ingredients', 'kitchen', 'nutrition',
      ],
    },
    {
      id: 'travel',
      name: 'Travel',
      description: 'Places, trips and tourism.',
      tags: [
        'destination', 'vacation', 'hotel', 'resort', 'flight', 'roadtrip', 'beach',
        'mountains', 'city', 'nature', 'itinerary', 'adventure', 'camping', 'hiking',
        'backpacking', 'tourism', 'travel-guide',
      ],
    },
    {
      id: 'fitness',
      name: 'Fitness',
      description: 'Exercise and physical wellbeing.',
      tags: [
        'gym', 'workout', 'strength', 'cardio', 'running', 'yoga', 'pilates',
        'mobility', 'stretching', 'bodybuilding', 'crossfit', 'exercise',
        'weight-loss', 'muscle',
      ],
    },
    {
      id: 'health',
      name: 'Health',
      description: 'Medical, wellness and healthy living.',
      tags: [
        'mental-health', 'wellness', 'sleep', 'fertility', 'pregnancy', 'self-care',
        'medicine', 'doctor', 'supplements', 'hydration', 'healthy-habits',
      ],
    },
    {
      id: 'home',
      name: 'Home',
      description: 'Home improvement and living spaces.',
      tags: [
        'interior', 'decor', 'organization', 'cleaning', 'storage', 'kitchen',
        'bedroom', 'bathroom', 'living-room', 'renovation', 'plants', 'furniture',
        'minimalism',
      ],
    },
    {
      id: 'relationships',
      name: 'Relationships',
      description: 'Romantic, family and social relationships.',
      tags: [
        'couple', 'romance', 'dating', 'marriage', 'wedding', 'family',
        'friendship', 'parenting', 'love', 'anniversary',
      ],
    },
    {
      id: 'education',
      name: 'Education',
      description: 'Learning and educational content.',
      tags: [
        'tutorial', 'guide', 'course', 'study', 'books', 'learning', 'tips',
        'how-to', 'explanation', 'facts',
      ],
    },
    {
      id: 'technology',
      name: 'Technology',
      description: 'Software, hardware and digital technology.',
      tags: [
        'ai', 'programming', 'coding', 'cybersecurity', 'gadgets', 'computer',
        'mobile', 'app', 'software', 'hardware', 'robotics', 'automation',
      ],
    },
    {
      id: 'finance',
      name: 'Finance',
      description: 'Money, investing and business.',
      tags: [
        'investing', 'stocks', 'crypto', 'budget', 'saving', 'business', 'startup',
        'entrepreneurship', 'marketing', 'sales', 'career', 'real-estate',
      ],
    },
    {
      id: 'art',
      name: 'Art',
      description: 'Creative arts and design.',
      tags: [
        'drawing', 'painting', 'illustration', 'digital-art', 'graphic-design',
        'crafts', 'sculpture', 'creative', 'animation',
      ],
    },
    {
      id: 'photography',
      name: 'Photography',
      description: 'Photography and videography.',
      tags: [
        'portrait', 'landscape', 'street', 'cinematic', 'editing', 'camera',
        'lighting', 'composition', 'drone', 'filmmaking',
      ],
    },
    {
      id: 'music',
      name: 'Music',
      description: 'Music and performance.',
      tags: [
        'song', 'singing', 'instrument', 'guitar', 'piano', 'concert', 'dance',
        'performance', 'playlist',
      ],
    },
    {
      id: 'entertainment',
      name: 'Entertainment',
      description: 'Movies, TV, celebrities and pop culture.',
      tags: [
        'movie', 'series', 'anime', 'celebrity', 'comedy', 'memes', 'gaming',
        'streaming', 'show',
      ],
    },
    {
      id: 'pets',
      name: 'Pets',
      description: 'Domestic animals and pet care.',
      tags: [
        'dog', 'cat', 'birds', 'fish', 'pet-care', 'training', 'adoption',
        'veterinary',
      ],
    },
    {
      id: 'sports',
      name: 'Sports',
      description: 'Sports and athletic events.',
      tags: [
        'football', 'cricket', 'basketball', 'tennis', 'badminton', 'cycling',
        'swimming', 'running', 'competition',
      ],
    },
    {
      id: 'lifestyle',
      name: 'Lifestyle',
      description: 'General lifestyle, routines and inspiration.',
      tags: [
        'routine', 'productivity', 'morning-routine', 'habits', 'motivation',
        'self-improvement', 'life-advice', 'vlog', 'daily-life',
      ],
    },
    {
      id: 'shopping',
      name: 'Shopping',
      description: 'Products, recommendations and reviews.',
      tags: [
        'review', 'recommendation', 'haul', 'wishlist', 'amazon', 'unboxing',
        'gift', 'shopping-guide',
      ],
    },
    {
      id: 'events',
      name: 'Events',
      description: 'Festivals, celebrations and public events.',
      tags: [
        'festival', 'concert', 'conference', 'birthday', 'party', 'ceremony',
        'cultural', 'celebration',
      ],
    },
    {
      id: 'other',
      name: 'Other',
      description: 'Fallback when no existing category is suitable.',
      tags: [],
    },
  ],
};

// ─── taxonomy helpers ─────────────────────────────────────────────────────────

function cloneTaxonomy(taxonomy) {
  return JSON.parse(JSON.stringify(taxonomy || DEFAULT_TAXONOMY));
}

function getCategoryMap(taxonomy) {
  const t = taxonomy || DEFAULT_TAXONOMY;
  const map = new Map();
  for (const c of t.categories || []) {
    if (c && c.id) map.set(String(c.id), c);
  }
  return map;
}

function getAllowedCategoryIds(taxonomy) {
  return [...getCategoryMap(taxonomy).keys()];
}

function formatTaxonomyBlock(taxonomy) {
  const t = taxonomy || DEFAULT_TAXONOMY;
  const lines = (t.categories || []).map((c) => {
    const tags = (c.tags || []).length ? c.tags.join(', ') : '(no tags — empty list)';
    return `- id: ${c.id}\n  name: ${c.name}\n  description: ${c.description || ''}\n  tags: ${tags}`;
  });
  return `CONTROLLED_TAXONOMY (version ${t.version || 1}):\n${lines.join('\n')}`;
}

/**
 * Build the full ChatGPT prompt: base instructions + controlled taxonomy.
 * @param {string} [customPrompt]
 * @param {object} [taxonomy] effective taxonomy (may include human-approved categories)
 */
function buildFullPrompt(customPrompt, taxonomy) {
  const base = (customPrompt && customPrompt.trim()) || DEFAULT_ANALYSIS_PROMPT.trim();
  const tax = taxonomy || DEFAULT_TAXONOMY;
  // Strip a previously appended taxonomy block so we always attach the latest.
  // Only match the footer block (starts at a line beginning), never mid-prompt text.
  const cleaned = base
    .replace(/\n+CONTROLLED_TAXONOMY \(version[\s\S]*$/i, '')
    .replace(/\n+Reference taxonomy tags:[\s\S]*$/i, '')
    .trim();
  return `${cleaned}\n\n${formatTaxonomyBlock(tax)}\n`;
}

function isLegacyAnalysisPrompt(text) {
  if (!text || !String(text).trim()) return true;
  const t = String(text);
  // Old v1 prompt forbade categorizing
  if (t.includes('Do not categorize')) return true;
  if (!t.includes('needs_new_category') && !t.includes('category_id')) return true;
  return false;
}

function slugifyCategoryId(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'new-category';
}

function normalizeTagList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    let tag = '';
    if (typeof item === 'string') tag = item.trim();
    else if (item && typeof item === 'object' && item.tag != null) tag = String(item.tag).trim();
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out;
}

function ensureMetadata(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  // Support both nested metadata and flat legacy fields
  const m = src.metadata && typeof src.metadata === 'object' ? src.metadata : src;
  const pickArr = (k) => (Array.isArray(m[k]) ? m[k].map(String) : []);
  return {
    title: m.title != null ? String(m.title) : '',
    summary: m.summary != null ? String(m.summary) : '',
    content_type: m.content_type != null ? String(m.content_type) : '',
    primary_subjects: pickArr('primary_subjects'),
    secondary_subjects: pickArr('secondary_subjects'),
    objects: pickArr('objects'),
    activities: pickArr('activities'),
    locations: pickArr('locations'),
    brands: pickArr('brands'),
    people: pickArr('people'),
    text_visible: pickArr('text_visible'),
    keywords: pickArr('keywords'),
    confidence: typeof m.confidence === 'number' ? m.confidence : Number(m.confidence) || 0,
  };
}

/**
 * Normalize model JSON into the stable analysis shape.
 * - Enforces category_id ∈ taxonomy (or needs_new_category)
 * - Keeps only controlled tags in tags[]; moves unknowns to suggested_tags
 * - Always nests descriptive fields under metadata
 *
 * @returns {{ ok: true, analysis: object } | { ok: false, error: string, analysis?: object }}
 */
function normalizeAnalysis(raw, taxonomy) {
  const tax = taxonomy || DEFAULT_TAXONOMY;
  const catMap = getCategoryMap(tax);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Analysis is not a JSON object' };
  }

  const needsNew =
    raw.needs_new_category === true ||
    raw.needsNewCategory === true ||
    String(raw.needs_new_category).toLowerCase() === 'true';

  let suggestedCategory = null;
  if (raw.suggested_category && typeof raw.suggested_category === 'object') {
    const sc = raw.suggested_category;
    suggestedCategory = {
      id: slugifyCategoryId(sc.id || sc.name || ''),
      name: String(sc.name || sc.id || 'New category').trim(),
      description: String(sc.description || '').trim(),
      reason: String(sc.reason || '').trim(),
    };
  }

  // Collect tag candidates from tags + any invented fields
  let tagCandidates = normalizeTagList(raw.tags);
  let suggested = normalizeTagList(raw.suggested_tags);

  // Flat legacy: keywords only — leave in metadata; do not auto-promote to tags

  let categoryId =
    raw.category_id != null && raw.category_id !== ''
      ? String(raw.category_id).trim().toLowerCase()
      : raw.category != null && raw.category !== ''
        ? String(raw.category).trim().toLowerCase()
        : null;

  // If model invented a category name that isn't in the map, treat as new-category request
  if (categoryId && !catMap.has(categoryId) && !needsNew) {
    if (!suggestedCategory) {
      suggestedCategory = {
        id: slugifyCategoryId(categoryId),
        name: categoryId,
        description: '',
        reason: 'Model returned a category_id not present in the controlled taxonomy.',
      };
    }
    return {
      ok: true,
      analysis: withAnalysisError({
        needs_new_category: true,
        category_id: null,
        tags: [],
        suggested_tags: [...new Set([...tagCandidates, ...suggested])],
        suggested_category: suggestedCategory,
        metadata: ensureMetadata(raw),
      }, raw),
    };
  }

  if (needsNew) {
    return {
      ok: true,
      analysis: withAnalysisError({
        needs_new_category: true,
        category_id: null,
        tags: [],
        suggested_tags: [...new Set([...tagCandidates, ...suggested])],
        suggested_category: suggestedCategory || {
          id: 'new-category',
          name: 'New category',
          description: '',
          reason: 'Model requested a new category without details.',
        },
        metadata: ensureMetadata(raw),
      }, raw),
    };
  }

  // Normal path: require a valid category
  if (!categoryId || !catMap.has(categoryId)) {
    // Soft fallback to other rather than failing the whole post
    categoryId = catMap.has('other') ? 'other' : getAllowedCategoryIds(tax)[0] || null;
  }

  const allowed = new Set((catMap.get(categoryId)?.tags || []).map((t) => String(t).toLowerCase()));
  const kept = [];
  const moved = [];
  // For "other" (empty tag list), all tag candidates become suggested_tags
  if (allowed.size === 0) {
    moved.push(...tagCandidates);
  } else {
    for (const t of tagCandidates) {
      if (allowed.has(t.toLowerCase())) kept.push(t);
      else moved.push(t);
    }
  }

  // Prefer canonical casing from taxonomy
  const canonical = new Map(
    (catMap.get(categoryId)?.tags || []).map((t) => [String(t).toLowerCase(), t]),
  );
  const finalTags = kept.map((t) => canonical.get(t.toLowerCase()) || t);

  const finalSuggested = [];
  const seenSug = new Set();
  for (const t of [...moved, ...suggested]) {
    const k = t.toLowerCase();
    if (seenSug.has(k)) continue;
    // Don't re-suggest tags that are already controlled for this category
    if (allowed.has(k)) continue;
    seenSug.add(k);
    finalSuggested.push(t);
  }

  return {
    ok: true,
    analysis: withAnalysisError({
      needs_new_category: false,
      category_id: categoryId,
      tags: finalTags,
      suggested_tags: finalSuggested,
      metadata: ensureMetadata(raw),
    }, raw),
  };
}

/**
 * Apply a human decision after needs_new_category pause.
 * @param {object} analysis normalized analysis with needs_new_category
 * @param {{ action: 'approve'|'use_other'|'use_existing', categoryId?: string, newCategory?: object }} decision
 * @param {object} taxonomy
 * @returns {{ analysis: object, taxonomy: object }}
 */
function applyCategoryDecision(analysis, decision, taxonomy) {
  const tax = cloneTaxonomy(taxonomy || DEFAULT_TAXONOMY);
  const base = analysis && typeof analysis === 'object' ? { ...analysis } : {};
  const metadata = ensureMetadata(base);
  const suggestedTags = normalizeTagList(base.suggested_tags);
  const action = decision?.action || 'use_other';

  if (action === 'approve') {
    const sc = decision.newCategory || base.suggested_category || {};
    const id = slugifyCategoryId(sc.id || sc.name || 'new-category');
    // Avoid colliding with existing ids
    let finalId = id;
    const existing = new Set((tax.categories || []).map((c) => c.id));
    if (existing.has(finalId)) {
      let n = 2;
      while (existing.has(`${id}-${n}`)) n += 1;
      finalId = `${id}-${n}`;
    }
    const newCat = {
      id: finalId,
      name: String(sc.name || finalId).trim(),
      description: String(sc.description || '').trim(),
      tags: normalizeTagList(sc.tags || suggestedTags),
    };
    // Insert before "other" if present
    const cats = tax.categories || [];
    const otherIdx = cats.findIndex((c) => c.id === 'other');
    if (otherIdx >= 0) cats.splice(otherIdx, 0, newCat);
    else cats.push(newCat);
    tax.categories = cats;
    tax.version = Number(tax.version || 1) + 1;

    const allowed = new Set(newCat.tags.map((t) => t.toLowerCase()));
    const tags = suggestedTags.filter((t) => allowed.has(t.toLowerCase()));
    const leftover = suggestedTags.filter((t) => !allowed.has(t.toLowerCase()));

    return {
      taxonomy: tax,
      analysis: {
        needs_new_category: false,
        category_id: finalId,
        tags,
        suggested_tags: leftover,
        metadata,
        category_decision: {
          action: 'approve',
          category_id: finalId,
          at: new Date().toISOString(),
        },
      },
    };
  }

  if (action === 'use_existing') {
    const catMap = getCategoryMap(tax);
    let categoryId = String(decision.categoryId || 'other').trim().toLowerCase();
    if (!catMap.has(categoryId)) categoryId = catMap.has('other') ? 'other' : [...catMap.keys()][0];
    const allowed = new Set((catMap.get(categoryId)?.tags || []).map((t) => String(t).toLowerCase()));
    const canonical = new Map(
      (catMap.get(categoryId)?.tags || []).map((t) => [String(t).toLowerCase(), t]),
    );
    const tags = [];
    const leftover = [];
    for (const t of suggestedTags) {
      if (allowed.has(t.toLowerCase())) tags.push(canonical.get(t.toLowerCase()) || t);
      else leftover.push(t);
    }
    return {
      taxonomy: tax,
      analysis: {
        needs_new_category: false,
        category_id: categoryId,
        tags,
        suggested_tags: leftover,
        metadata,
        category_decision: {
          action: 'use_existing',
          category_id: categoryId,
          at: new Date().toISOString(),
        },
      },
    };
  }

  // use_other (default)
  return {
    taxonomy: tax,
    analysis: {
      needs_new_category: false,
      category_id: 'other',
      tags: [],
      suggested_tags: suggestedTags,
      metadata,
      category_decision: {
        action: 'use_other',
        category_id: 'other',
        at: new Date().toISOString(),
      },
    },
  };
}

function withAnalysisError(analysis, raw) {
  if (!raw || typeof raw !== 'object') return analysis;
  const err = raw.error != null ? String(raw.error).trim() : '';
  if (err) analysis.error = err;
  return analysis;
}

/**
 * ChatGPT sometimes returns valid JSON that says it never saw the media
 * (upload dropped / limit / attach failed silently). Treat as empty so we redo.
 */
const NO_MEDIA_VALUE_RE =
  /no media uploaded|no post (media|content) provided|no instagram (post )?(image|video|media|content)|no (image|video|media|visual|file|attachment)s?(?:,?\s+(?:and\s+)?(?:image|video|media|file|caption|or other)[^.\n]{0,80})?\s+(?:content\s+)?(?:was |were |is |are )?(?:not )?(provided|available|attached|uploaded|found|included|present)|did not (receive|get|find|see) (any )?(image|video|media|file|attachment)|cannot (see|access|find|analys)|nothing to analys|no content (was |is )?(provided|available|to analys|included)|unable to (see|view|analys).{0,40}(image|video|media|file)|not (given|provided) any (image|video|media|file)|the post cannot be reliably|could not be (reliably )?inspected|inspection unavailable|file-reading environment|frame extraction (failed|was unavailable)|no visual content is inferred|cannot be (classified|determined) from the (available |provided )?(input|information)/i;

const PLACEHOLDER_KEYWORD_RE =
  /^(no[- ]?content|unavailable|inspection[- ]unavailable|video|unknown|none|n\/a|empty)$/i;

function collectAnalysisText(analysis, rawText) {
  const parts = [rawText || ''];
  const a = analysis && typeof analysis === 'object' ? analysis : null;
  if (!a) return parts.join('\n');
  const m = a.metadata && typeof a.metadata === 'object' ? a.metadata : {};
  for (const v of [a.error, a.summary, m.title, m.summary, m.content_type]) {
    if (v) parts.push(String(v));
  }
  return parts.join('\n');
}

function realKeywords(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((k) => {
    const s = String(k || '').trim();
    return s && !PLACEHOLDER_KEYWORD_RE.test(s);
  });
}

/**
 * @returns {string|null} reason if the result has no usable value, else null
 */
function valuelessAnalysisReason(analysis, rawText) {
  const blob = collectAnalysisText(analysis, rawText);
  if (NO_MEDIA_VALUE_RE.test(blob)) {
    if (/no media uploaded/i.test(blob)) {
      return 'no media uploaded';
    }
    if (/could not be (reliably )?inspected|inspection unavailable|file-reading environment|frame extraction/i.test(blob)) {
      return 'ChatGPT could not inspect the uploaded media';
    }
    return 'ChatGPT reported no media was provided';
  }

  if (!analysis || typeof analysis !== 'object' || Array.isArray(analysis)) {
    if (rawText && String(rawText).trim()) {
      return 'Could not parse a usable analysis object';
    }
    return 'Empty ChatGPT response';
  }

  if (/^no media uploaded$/i.test(String(analysis.error || '').trim())) {
    return 'no media uploaded';
  }

  const m = analysis.metadata && typeof analysis.metadata === 'object' ? analysis.metadata : {};
  const title = String(m.title || '').trim();
  const summary = String(m.summary || '').trim();
  const subjects = Array.isArray(m.primary_subjects) ? m.primary_subjects.filter(Boolean) : [];
  const keywords = realKeywords(m.keywords);
  const objects = Array.isArray(m.objects) ? m.objects.filter(Boolean) : [];
  const tags = Array.isArray(analysis.tags) ? analysis.tags.filter(Boolean) : [];
  const suggested = Array.isArray(analysis.suggested_tags) ? analysis.suggested_tags.filter(Boolean) : [];

  const hasSubstance =
    (title.length >= 3 && !NO_MEDIA_VALUE_RE.test(title)) ||
    (summary.length >= 40 && !NO_MEDIA_VALUE_RE.test(summary)) ||
    subjects.length > 0 ||
    keywords.length > 0 ||
    objects.length > 0 ||
    tags.length > 0 ||
    suggested.length > 0;

  if (!hasSubstance) {
    return 'Analysis has no usable title, summary, or subjects';
  }
  return null;
}

function isValuelessAnalysis(analysis, rawText) {
  return !!valuelessAnalysisReason(analysis, rawText);
}

// Node / tests
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    DEFAULT_PROMPT_VERSION,
    DEFAULT_ANALYSIS_PROMPT,
    DEFAULT_TAXONOMY,
    cloneTaxonomy,
    getCategoryMap,
    getAllowedCategoryIds,
    formatTaxonomyBlock,
    buildFullPrompt,
    isLegacyAnalysisPrompt,
    slugifyCategoryId,
    normalizeAnalysis,
    applyCategoryDecision,
    ensureMetadata,
    valuelessAnalysisReason,
    isValuelessAnalysis,
  };
}
