import { type ListItemRef, rebaseListItems } from "~/lib/offline-merge";

/**
 * Turns a list form submission into one that applies our queued edits
 * (`baseline` to `desired`) on top of `fresh` server state. Changes `formData`.
 *
 * Additions need special handling: mutate_list never creates a row from an
 * items[] entry with an unrecognized id (a queued add's client-generated
 * uuid): it's a no-op there, not an insert. So items[] is rebased as usual,
 * and every addition's value goes separately through `newItems` (migration
 * 20260806000000), one row minted per entry. Its id goes along in the parallel
 * `newItemIds` and becomes the row's id (migration 20261011000000), so sending
 * the same edits twice, after a reload or a lost response, adds nothing twice.
 *
 * `new`, the single value the add input uses, is cleared: the additions
 * already carry it, and whatever is being typed there now isn't an add.
 *
 * `seen` becomes the fresh rows, since that's what the edits are now based on.
 */
export function rebaseSubmission(
  formData: FormData,
  edits: { baseline: ListItemRef[]; desired: ListItemRef[]; fresh: ListItemRef[] },
) {
  const { baseline, desired } = edits;
  const rebased = rebaseListItems(edits);
  const baselineIds = new Set(baseline.map(({ id }) => id));
  const desiredIds = new Set(desired.map(({ id }) => id));

  for (const key of Array.from(formData.keys())) {
    if (/^items\[\d+\]\.(id|value)$|^(deletedIds|newItems|newItemIds)\[\d+\]$/.test(key)) {
      formData.delete(key);
    }
  }
  rebased.forEach(({ id, value }, index) => {
    formData.append(`items[${index}].id`, id);
    formData.append(`items[${index}].value`, value);
  });
  formData.set("new", "");
  formData.set("seen", JSON.stringify(edits.fresh));
  desired
    .filter(({ id }) => !baselineIds.has(id))
    .forEach(({ id, value }, index) => {
      formData.append(`newItems[${index}]`, value);
      formData.append(`newItemIds[${index}]`, id);
    });
  baseline
    .filter(({ id }) => !desiredIds.has(id))
    .forEach(({ id }, index) => formData.append(`deletedIds[${index}]`, id));

  return rebased;
}
