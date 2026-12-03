package phone

import (
	"bytes"
	"context"
	"reflect"
	"testing"
	"time"

	"github.com/danielpaulus/go-ios/ios/display"
	"github.com/danielpaulus/go-ios/ios/xpc"
)

func TestDisplayNegotiationWire(t *testing.T) {
	incoming, outgoing := new(bytes.Buffer), new(bytes.Buffer)
	if err := xpc.EncodeMessage(incoming, xpc.Message{Flags: xpc.AlwaysSetFlag | xpc.DataFlag, Id: 1, Body: map[string]interface{}{"CoreDevice.output": map[string]interface{}{}}}); err != nil {
		t.Fatal(err)
	}
	if err := xpc.EncodeMessage(incoming, xpc.Message{Flags: xpc.AlwaysSetFlag | xpc.DataFlag, Id: 2, Body: map[string]interface{}{"CoreDevice.output": map[string]interface{}{"stoppedStreams": []interface{}{uint64(101), uint64(202)}}}}); err != nil {
		t.Fatal(err)
	}
	conn, err := xpc.New(outgoing, incoming, nil, nopCloser{})
	if err != nil {
		t.Fatal(err)
	}
	service := display.NewWithConnection(conn)
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	offer := []byte("synthetic-offer")
	_, _, err = service.StartVideoStreamWithOffer(ctx, display.VideoStreamRequest{ReceiverIP: "fd00::1", ReceiverPort: 12345, SenderIP: "fd00::2", DisplayID: 1}, offer)
	if err != nil {
		t.Fatal(err)
	}
	stopped, err := service.StopMediaStreams(ctx, []uint32{101, 202})
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(stopped, []uint32{101, 202}) {
		t.Fatalf("unexpected stopped streams: %v", stopped)
	}
	start, err := xpc.DecodeMessage(outgoing)
	if err != nil {
		t.Fatal(err)
	}
	input := start.Body["CoreDevice.input"].(map[string]interface{})
	if input["receiverPort"] != uint64(12345) || !bytes.Equal(input["negotiatorOffer"].([]byte), offer) {
		t.Fatal("missing media negotiation")
	}
	stop, err := xpc.DecodeMessage(outgoing)
	if err != nil {
		t.Fatal(err)
	}
	stopInput := stop.Body["CoreDevice.input"].(map[string]interface{})
	if stopInput["stopAll"] != false {
		t.Fatal("stream stop must be scoped")
	}
	if got := stopInput["identifiers"]; !reflect.DeepEqual(got, []interface{}{uint64(101), uint64(202)}) {
		t.Fatalf("wrong stop identifiers: %#v", got)
	}
}
func TestMissingDeveloperModeIsUnknown(t *testing.T) {
	for _, value := range []map[string]interface{}{{}, {"DeveloperModeStatus": "false"}, {"DeveloperModeStatus": nil}} {
		if DeveloperModeStatus(value) != "unknown" {
			t.Fatal("missing/malformed status became disabled")
		}
	}
}
