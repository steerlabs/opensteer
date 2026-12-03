package display

import (
	"bytes"
	"context"
	"errors"
	"io"
	"reflect"
	"testing"

	"github.com/google/uuid"
)

type stopChannel struct {
	sendErr, receiveErr error
	sent                map[string]interface{}
	reply               map[string]interface{}
}

func (c *stopChannel) Send(m map[string]interface{}, _ ...uint32) error { c.sent = m; return c.sendErr }
func (c *stopChannel) ReceiveOnServerClientStream() (map[string]interface{}, error) {
	return c.reply, c.receiveErr
}
func (c *stopChannel) Close() error { return nil }

func TestStopMediaStreamsEncodesScopedIdentifiers(t *testing.T) {
	channel := &stopChannel{
		reply: map[string]interface{}{
			"CoreDevice.output": map[string]interface{}{
				"stoppedStreams": []interface{}{uint64(101), uint64(202)},
			},
		},
	}
	service := NewWithConnection(channel)
	stopped, err := service.StopMediaStreams(context.Background(), []uint32{101, 0, 202, 101})
	if err != nil {
		t.Fatalf("StopMediaStreams failed: %v", err)
	}
	if !reflect.DeepEqual(stopped, []uint32{101, 202}) {
		t.Fatalf("stoppedStreams = %v, want [101 202]", stopped)
	}
	input := channel.sent["CoreDevice.input"].(map[string]interface{})
	if input["stopAll"] != false {
		t.Fatal("scoped stop omitted stopAll=false")
	}
	if _, hasLegacy := input["avcMediaStreamOptionClientSessionID"]; hasLegacy {
		t.Fatal("scoped stop sent unsupported avcMediaStreamOptionClientSessionID field")
	}
	if got := input["identifiers"]; !reflect.DeepEqual(got, []interface{}{uint64(101), uint64(202)}) {
		t.Fatalf("identifiers = %#v, want [101 202]", got)
	}
}

func TestStopMediaStreamsRequiresIdentifiersAndPropagatesErrors(t *testing.T) {
	service := NewWithConnection(&stopChannel{})
	if _, err := service.StopMediaStreams(context.Background(), nil); err == nil {
		t.Fatal("accepted empty identifiers")
	}
	if _, err := service.StopMediaStreams(context.Background(), []uint32{0}); err == nil {
		t.Fatal("accepted zero-only identifiers")
	}
	// Transport drop on a scoped stop must surface as an error so cached XPC
	// channels can redial rather than falsely treating a dead socket as stopped.
	for _, tc := range []struct {
		name          string
		send, receive error
		reply         map[string]interface{}
	}{
		{"send-eof", io.EOF, nil, nil},
		{"receive-eof", nil, io.EOF, nil},
		{"receive-unexpected-eof", nil, io.ErrUnexpectedEOF, nil},
		{"coredevice-error", nil, nil, map[string]interface{}{"CoreDevice.error": map[string]interface{}{"domain": "com.apple.dt.CoreDeviceError", "code": int64(9009)}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			channel := &stopChannel{sendErr: tc.send, receiveErr: tc.receive, reply: tc.reply}
			if _, err := NewWithConnection(channel).StopMediaStreams(context.Background(), []uint32{42}); err == nil {
				t.Fatalf("%s became success", tc.name)
			}
		})
	}
}

func TestLegacyDisplayStopFlag(t *testing.T) {
	for _, test := range []struct {
		send, receive error
		want          bool
	}{{nil, io.EOF, true}, {nil, io.ErrUnexpectedEOF, true}, {io.EOF, nil, false}, {nil, errors.New("invalid frame"), false}} {
		channel := &stopChannel{sendErr: test.send, receiveErr: test.receive}
		service := NewWithConnection(channel)
		err := service.StopMediaStream(context.Background(), uuid.New())
		if (err == nil) != test.want {
			t.Fatalf("send=%v receive=%v: %v", test.send, test.receive, err)
		}
		input := channel.sent["CoreDevice.input"].(map[string]interface{})
		if input["stopAll"] != true {
			t.Fatal("legacy stop omitted stopAll=true")
		}
	}
	channel := &stopChannel{reply: map[string]interface{}{"CoreDevice.error": map[string]interface{}{"domain": "test", "code": int64(1)}}}
	if NewWithConnection(channel).StopMediaStream(context.Background(), uuid.New()) == nil {
		t.Fatal("explicit stop rejection became success")
	}
}

func TestStartVideoStreamReturnsFullOutput(t *testing.T) {
	output := map[string]interface{}{"senderPort": uint64(5555), "negotiatorAnswer": []byte{1, 2}}
	channel := &stopChannel{reply: map[string]interface{}{"CoreDevice.output": output}}
	service := NewWithConnection(channel)
	offer := []byte{7, 8, 9}
	id, got, err := service.StartVideoStreamWithOffer(context.Background(), VideoStreamRequest{
		ReceiverIP: "fd00::1", ReceiverPort: 54321, SenderIP: "fd00::2", DisplayID: 3,
	}, offer)
	if err != nil || id == uuid.Nil || got["senderPort"] != uint64(5555) ||
		!bytes.Equal(got["negotiatorAnswer"].([]byte), output["negotiatorAnswer"].([]byte)) {
		t.Fatalf("missing CoreDevice output: %v", err)
	}
	input := channel.sent["CoreDevice.input"].(map[string]interface{})
	options := input["options"].(map[string]interface{})
	session := options["avcMediaStreamOptionClientSessionID"].(map[string]interface{})
	if !bytes.Equal(input["negotiatorOffer"].([]byte), offer) || session["uuid"] != id ||
		options["VideoStreamForDisplayID"].(map[string]interface{})["int"] != int64(3) ||
		input["timeout"] != streamTimeoutSeconds {
		t.Fatal("wrong offer, timeout or display routing")
	}
}
