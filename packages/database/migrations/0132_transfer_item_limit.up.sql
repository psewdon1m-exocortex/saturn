ALTER TABLE owner_preferences
  ADD COLUMN maximum_transfer_items integer NOT NULL DEFAULT 10000,
  ADD CONSTRAINT owner_preferences_maximum_transfer_items_check
    CHECK (maximum_transfer_items BETWEEN 1 AND 10000);
