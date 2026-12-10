PROGRAM main
  VAR
    client1 : MQTT_CLIENT;
    sub1_1 : MQTT_SUBSCRIBE;
    sub1_2 : MQTT_SUBSCRIBE;
    sub1_3 : MQTT_SUBSCRIBE;
    sub1_4 : MQTT_SUBSCRIBE;
    pub1 : MQTT_PUBLISH;
    unsub1 : MQTT_UNSUBSCRIBE;
    client2 : MQTT_CLIENT;
    sub2_1 : MQTT_SUBSCRIBE;
    sub2_2 : MQTT_SUBSCRIBE;
    sub2_3 : MQTT_SUBSCRIBE;
    sub2_4 : MQTT_SUBSCRIBE;
    pub2 : MQTT_PUBLISH;
    unsub2 : MQTT_UNSUBSCRIBE;
    subscribe1 : BOOL;
    echo1 : BOOL;
    error1 : DINT;
    subscribe2 : BOOL;
    echo2 : BOOL;
    error2 : DINT;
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
  client2(ENABLE := TRUE, BROKER := '10.0.0.5', CLIENT_ID := 'limits-2', TLS := FALSE);
  subscribe2 := subscribe2 OR client2.CONNECTED;
  sub2_1(CLIENT := client2.CONNECTION, EXECUTE := subscribe2, TOPIC_FILTER := 'plant/+/cmd', QOS := 1);
  sub2_2(CLIENT := client2.CONNECTION, EXECUTE := subscribe2, TOPIC_FILTER := 'plant/line1/#', QOS := 0);
  sub2_3(CLIENT := client2.CONNECTION, EXECUTE := subscribe2, TOPIC_FILTER := 'plant/+/state', QOS := 1);
  sub2_4(CLIENT := client2.CONNECTION, EXECUTE := subscribe2, TOPIC_FILTER := 'site/#', QOS := 0);
  echo2 := sub2_1.RECEIVED;
  pub2(CLIENT := client2.CONNECTION, EXECUTE := echo2, TOPIC := 'plant/echo/2', PAYLOAD := sub2_1.PAYLOAD, QOS := 1);
  unsub2(CLIENT := client2.CONNECTION, EXECUTE := FALSE, TOPIC_FILTER := 'plant/line1/#');
  error2 := client2.ERROR_ID;
END_PROGRAM
