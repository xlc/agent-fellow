CREATE INDEX attempts_delivered_message
  ON attempts (json_extract(receipt,'$.receipt.messageId'))
  WHERE status='delivered';
