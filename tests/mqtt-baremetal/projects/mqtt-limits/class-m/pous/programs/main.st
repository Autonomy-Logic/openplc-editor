PROGRAM main
  VAR
    client1 : MQTT_CLIENT;
    sub1_1 : MQTT_SUBSCRIBE;
    sub1_2 : MQTT_SUBSCRIBE;
    sub1_3 : MQTT_SUBSCRIBE;
    sub1_4 : MQTT_SUBSCRIBE;
    pub1 : MQTT_PUBLISH;
    unsub1 : MQTT_UNSUBSCRIBE;
    subscribe1 : BOOL;
    echo1 : BOOL;
    error1 : DINT;
  END_VAR
  client1(ENABLE := TRUE, BROKER := '10.0.0.5', CLIENT_ID := 'limits-1', TLS := FALSE);
  subscribe1 := subscribe1 OR client1.CONNECTED;
  sub1_1(CLIENT := client1.CONNECTION, EXECUTE := subscribe1, TOPIC_FILTER := 'plant/+/cmd', QOS := 1);
  sub1_2(CLIENT := client1.CONNECTION, EXECUTE := subscribe1, TOPIC_FILTER := 'plant/line1/#', QOS := 0);
  sub1_3(CLIENT := client1.CONNECTION, EXECUTE := subscribe1, TOPIC_FILTER := 'plant/+/state', QOS := 1);
  sub1_4(CLIENT := client1.CONNECTION, EXECUTE := subscribe1, TOPIC_FILTER := 'site/#', QOS := 0);
  echo1 := sub1_1.RECEIVED;
  pub1(CLIENT := client1.CONNECTION, EXECUTE := echo1, TOPIC := 'plant/echo/1', PAYLOAD := sub1_1.PAYLOAD, QOS := 1);
  unsub1(CLIENT := client1.CONNECTION, EXECUTE := FALSE, TOPIC_FILTER := 'plant/line1/#');
  error1 := client1.ERROR_ID;
END_PROGRAM
