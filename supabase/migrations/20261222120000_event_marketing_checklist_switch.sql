-- Let an event category, or a single event, opt out of the marketing checklist.
--
-- A free weekly night with no bookings (ladies' darts) was getting the same seven marketing
-- tasks, badge count and overdue email lines as a promoted night.
--
-- Backwards compatible: the category column is defaulted to on and the event column is nullable
-- (null means "follow the category"), so every existing event behaves as before. No data changes.

alter table public.event_categories
  add column if not exists default_marketing_checklist_enabled boolean not null default true;

alter table public.events
  add column if not exists marketing_checklist_enabled boolean;

comment on column public.event_categories.default_marketing_checklist_enabled is
  'Whether events in this category get the marketing checklist, unless the event says otherwise.';

comment on column public.events.marketing_checklist_enabled is
  'Event override for the marketing checklist. Null follows the category.';
