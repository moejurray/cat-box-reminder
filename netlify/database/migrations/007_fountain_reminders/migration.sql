CREATE TABLE fountain_reminder_slots (
  task TEXT NOT NULL,
  local_date DATE NOT NULL,
  PRIMARY KEY (task, local_date)
);
