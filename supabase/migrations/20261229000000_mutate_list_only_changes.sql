-- mutate_list writes the value and position of every row submitted, and
-- couldn't tell what the user had actually changed. Three bugs came from that:
--
-- 1. A new position counted as news. Deleting the first item moved the rest
--    up, which bumped their updated_at and so marked them all unread for every
--    other member. Now only new text does.
-- 2. lists.updated_at never changed with the items. Home compares it to decide
--    whether its saved copy is stale, so it could keep showing old counts. Now
--    any item change updates it.
-- 3. A save from a page that's out of date put back text and positions others
--    had changed since. The payload can now say what the user did:
--      editedIds: write only these rows' text;
--      reordered: false leaves every position alone.
--    Without these keys (pages loaded before this) everything counts, as
--    before.
--
-- Otherwise unchanged from 20261111000000. The previous function ignores the
-- keys, so either side can deploy first.
DROP FUNCTION IF EXISTS public.mutate_list(text, jsonb, bigint);

CREATE FUNCTION public.mutate_list(
  p_list_slug text,
  p_payload jsonb,
  p_mutated_at bigint
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_user_id uuid := auth.uid();
  v_list_id uuid;
  v_has_item_mutation boolean := false;
  v_has_deletion boolean := false;
  v_add_value text;
  v_new_item record;
  v_new_item_id uuid;
  v_theme_primary text;
  v_theme_secondary text;
  v_theme_style text;
  v_next_sort_order integer;
  v_item record;
  v_item_id uuid;
  v_item_value text;
  v_item_sort_order integer;
  v_submitted_ids uuid[] := '{}';
  v_items_result jsonb;
  -- Both optional: without them, every submitted value and position counts.
  v_edited_ids jsonb := p_payload -> 'editedIds';
  v_reordered boolean := COALESCE((p_payload ->> 'reordered')::boolean, true);
  v_value_counts boolean;
BEGIN
  SELECT id
  INTO v_list_id
  FROM public.lists
  WHERE slug = p_list_slug
    AND state = 'active'
    AND public.has_list_access(id)
  LIMIT 1;

  IF v_list_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_found');
  END IF;

  FOR v_item IN
    SELECT value, ordinality - 1 AS sort_order
    FROM jsonb_array_elements(COALESCE(p_payload -> 'items', '[]'::jsonb)) WITH ORDINALITY
  LOOP
    IF (v_item.value ->> 'id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
      CONTINUE;
    END IF;

    v_item_id := (v_item.value ->> 'id')::uuid;
    v_item_value := v_item.value ->> 'value';
    v_item_sort_order := v_item.sort_order;

    v_submitted_ids := array_append(v_submitted_ids, v_item_id);

    v_value_counts := v_edited_ids IS NULL OR v_edited_ids ? v_item_id::text;

    -- updated_at is what makes an item unread, so only new text changes it.
    UPDATE public.list_items AS li
    SET
      value = CASE WHEN v_value_counts THEN v_item_value ELSE li.value END,
      sort_order = CASE WHEN v_reordered THEN v_item_sort_order ELSE li.sort_order END,
      updated_at = CASE
        WHEN v_value_counts AND li.value IS DISTINCT FROM v_item_value THEN p_mutated_at
        ELSE li.updated_at
      END
    WHERE li.id = v_item_id
      AND li.list_id = v_list_id
      AND (
        (v_value_counts AND li.value IS DISTINCT FROM v_item_value)
        OR (v_reordered AND li.sort_order IS DISTINCT FROM v_item_sort_order)
      );

    IF FOUND THEN
      v_has_item_mutation := true;
    END IF;
  END LOOP;

  IF p_payload ? 'deletedIds' THEN
    -- Explicit deletions: only what the client says it deleted.
    UPDATE public.list_items
    SET
      state = 'deleted',
      updated_at = p_mutated_at
    WHERE list_id = v_list_id
      AND state = 'active'
      AND id::text IN (
        SELECT lower(deleted_id)
        FROM jsonb_array_elements_text(
          CASE
            WHEN jsonb_typeof(p_payload -> 'deletedIds') = 'array' THEN p_payload -> 'deletedIds'
            ELSE '[]'::jsonb
          END
        ) AS deleted_id
      );
    v_has_deletion := FOUND;

    -- Rows the client didn't submit are ones it hasn't seen yet (e.g. added
    -- on another device). Keep them, after the submitted rows, in their
    -- existing order, so their sort_order can't collide with the indexes
    -- just written above.
    IF v_reordered AND cardinality(v_submitted_ids) > 0 THEN
      UPDATE public.list_items AS li
      SET sort_order = unseen.new_sort_order
      FROM (
        SELECT
          id,
          cardinality(v_submitted_ids)
            + row_number() OVER (ORDER BY sort_order, updated_at) - 1 AS new_sort_order
        FROM public.list_items
        WHERE list_id = v_list_id
          AND state = 'active'
          AND NOT (id = ANY(v_submitted_ids))
      ) AS unseen
      WHERE li.id = unseen.id
        AND li.sort_order IS DISTINCT FROM unseen.new_sort_order;
    END IF;
  ELSE
    -- Legacy clients: anything active in the DB but missing from the
    -- submitted array was removed client-side. This must run before the
    -- add-inserts below: newly-added rows aren't in the submitted array
    -- either, and would otherwise look deleted in the very same request that
    -- created them.
    UPDATE public.list_items
    SET
      state = 'deleted',
      updated_at = p_mutated_at
    WHERE list_id = v_list_id
      AND state = 'active'
      AND NOT (id = ANY(v_submitted_ids));
    v_has_deletion := FOUND;
  END IF;

  IF v_has_deletion THEN
    v_has_item_mutation := true;

    DELETE FROM public.list_items
    WHERE id IN (
      SELECT id
      FROM (
        SELECT
          id,
          row_number() OVER (ORDER BY updated_at DESC) AS row_num
        FROM public.list_items
        WHERE list_id = v_list_id
          AND state = 'deleted'
      ) AS ranked
      WHERE row_num > 10
    );
  END IF;

  v_add_value := p_payload ->> 'new';

  IF COALESCE(v_add_value, '') <> '' THEN
    SELECT GREATEST(0, COALESCE(MAX(sort_order), 0)) + 1
    INTO v_next_sort_order
    FROM public.list_items
    WHERE list_id = v_list_id;

    INSERT INTO public.list_items (id, list_id, value, state, updated_at, sort_order)
    VALUES (gen_random_uuid(), v_list_id, v_add_value, 'active', p_mutated_at, v_next_sort_order);

    v_has_item_mutation := true;
  END IF;

  FOR v_new_item IN
    SELECT value, ordinality
    FROM jsonb_array_elements_text(COALESCE(p_payload -> 'newItems', '[]'::jsonb)) WITH ORDINALITY
  LOOP
    IF COALESCE(v_new_item.value, '') = '' THEN
      CONTINUE;
    END IF;

    v_new_item_id := CASE
      WHEN (p_payload -> 'newItemIds' ->> (v_new_item.ordinality - 1)::int)
        ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
        THEN (p_payload -> 'newItemIds' ->> (v_new_item.ordinality - 1)::int)::uuid
      ELSE gen_random_uuid()
    END;

    SELECT GREATEST(0, COALESCE(MAX(sort_order), 0)) + 1
    INTO v_next_sort_order
    FROM public.list_items
    WHERE list_id = v_list_id;

    INSERT INTO public.list_items (id, list_id, value, state, updated_at, sort_order)
    VALUES (v_new_item_id, v_list_id, v_new_item.value, 'active', p_mutated_at, v_next_sort_order)
    ON CONFLICT (id) DO NOTHING;

    IF FOUND THEN
      v_has_item_mutation := true;
    END IF;
  END LOOP;

  v_theme_primary := p_payload ->> 'themePrimary';
  v_theme_secondary := p_payload ->> 'themeSecondary';

  IF COALESCE(v_theme_primary, '') <> '' AND COALESCE(v_theme_secondary, '') <> '' THEN
    UPDATE public.lists
    SET
      theme_primary = v_theme_primary,
      theme_secondary = v_theme_secondary
    WHERE id = v_list_id;
  END IF;

  -- Only sent when someone saves a list style, so a stale tab adding an item
  -- can't reset it. 'default' clears the override.
  IF p_payload ? 'themeStyle' THEN
    v_theme_style := NULLIF(p_payload ->> 'themeStyle', 'default');
    UPDATE public.lists
    SET theme_style = v_theme_style
    WHERE id = v_list_id;
  END IF;

  -- Always a new value, even if the caller's clock is behind.
  IF v_has_item_mutation THEN
    UPDATE public.lists
    SET updated_at = GREATEST(updated_at + 1, p_mutated_at)
    WHERE id = v_list_id;
  END IF;

  IF v_has_item_mutation AND v_user_id IS NOT NULL THEN
    INSERT INTO public.list_views (list_id, user_id, viewed_at)
    VALUES (v_list_id, v_user_id, p_mutated_at)
    ON CONFLICT (list_id, user_id)
    DO UPDATE SET viewed_at = EXCLUDED.viewed_at;
  END IF;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', id,
        'value', value,
        'state', state,
        'updatedAt', updated_at,
        'sortOrder', sort_order
      )
      ORDER BY sort_order
    ),
    '[]'::jsonb
  )
  INTO v_items_result
  FROM public.list_items
  WHERE list_id = v_list_id;

  RETURN jsonb_build_object(
    'ok', true,
    'listId', v_list_id,
    'hasItemMutation', v_has_item_mutation,
    'items', v_items_result
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.mutate_list(text, jsonb, bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.mutate_list(text, jsonb, bigint) TO service_role;
REVOKE ALL ON FUNCTION public.mutate_list(text, jsonb, bigint) FROM anon;
